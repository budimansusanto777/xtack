// @ts-check
import fs from "node:fs";
import path from "node:path";
import {
  getGrafanaEnv,
  readSettingsJson,
  writeSettingsJson,
} from "../lib/config.mjs";
import { readJsonBody, sendJson } from "../lib/http.mjs";
import {
  INFRA_SIDECAR_CONTAINERS,
  MIN_SWEEP_GAP_MS,
  VALID_WATCH_KINDS,
  annotateRecentDeploys,
  collectGcpSignals,
  collectGrafanaSignals,
  collectRecentDeploys,
  collectServiceHealthSignals,
  escapePromRegex,
  evaluateSweep,
  extractPromVector,
  normalizeScope,
  normalizeWatchItem,
  resolveServiceHealthTargets,
  resolveWatchlist,
} from "../lib/observability.mjs";
import {
  KUBE_TIMELINE_MAX_SNAPSHOTS,
  KUBE_TIMELINE_MIN_REFRESH_MS,
  KUBE_TIMELINE_STALE_AFTER_MS,
  TIMELINE_KINDS,
  TIMELINE_RANGE_HOURS,
  applyEnvironments,
  collectKubeTimeline,
  normalizeTimelineFilters,
  timelineFilterKey,
} from "../lib/kube-timeline.mjs";
import { DEFAULT_ENVIRONMENT_RULES } from "../lib/environments.mjs";
import {
  PUBSUB_HIGH_BACKLOG,
  PUBSUB_INVENTORY_MIN_REFRESH_MS,
  PUBSUB_INVENTORY_STALE_AFTER_MS,
  PUBSUB_VERY_HIGH_BACKLOG,
  collectPubsubInventory,
  normalizeInventoryProjects,
} from "../lib/pubsub-inventory.mjs";

/**
 * Observability routes: scoped 5m/1m sweep, discovery, stateful rules, and watchlist.
 * @param {any} ctx
 */
export function createObservabilityRoutes(ctx) {
  const { env, installDir, nowFn, clients } = ctx;
  const watchStatePath = path.join(installDir, "watch-state.local.json");
  const timelineStorePath = path.join(installDir, "kube-timeline.local.json");

  /** @returns {{ schemaVersion: number, snapshots: Record<string, any> }} */
  function readTimelineStore() {
    try {
      const parsed = JSON.parse(fs.readFileSync(timelineStorePath, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.snapshots && typeof parsed.snapshots === "object") {
        return { schemaVersion: 1, snapshots: parsed.snapshots };
      }
    } catch {
      // Missing or unreadable store: start empty.
    }
    return { schemaVersion: 1, snapshots: {} };
  }

  /** Keep the newest snapshots only. @param {Record<string, any>} snapshots */
  function writeTimelineStore(snapshots) {
    const kept = Object.entries(snapshots)
      .sort((a, b) => Date.parse(b[1]?.fetchedAt || "") - Date.parse(a[1]?.fetchedAt || ""))
      .slice(0, KUBE_TIMELINE_MAX_SNAPSHOTS);
    fs.mkdirSync(installDir, { recursive: true });
    const tmp = `${timelineStorePath}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ schemaVersion: 1, snapshots: Object.fromEntries(kept) }) + "\n",
      "utf8"
    );
    fs.renameSync(tmp, timelineStorePath);
  }

  /** @type {Map<string, Promise<any>>} */
  const inFlightTimelines = new Map();

  const inventoryStorePath = path.join(installDir, "pubsub-inventory.local.json");

  /** @returns {{ fetchedAt: string | null, projects: Record<string, any> }} */
  function readInventoryStore() {
    try {
      const parsed = JSON.parse(fs.readFileSync(inventoryStorePath, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.projects && typeof parsed.projects === "object") {
        return { fetchedAt: typeof parsed.fetchedAt === "string" ? parsed.fetchedAt : null, projects: parsed.projects };
      }
    } catch {
      // Missing or unreadable store: nothing read yet.
    }
    return { fetchedAt: null, projects: {} };
  }

  /** @param {{ fetchedAt: string | null, projects: Record<string, any> }} store */
  function writeInventoryStore(store) {
    fs.mkdirSync(installDir, { recursive: true });
    const tmp = `${inventoryStorePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, ...store }) + "\n", "utf8");
    fs.renameSync(tmp, inventoryStorePath);
  }

  function inventoryProjectIds() {
    return normalizeInventoryProjects(getScopeAndWatchlist().scope.gcpProjects);
  }

  /**
   * @param {{ fetchedAt: string | null, projects: Record<string, any> }} store
   * @param {string[]} projectIds
   * @param {{ throttled?: boolean }} [extra]
   */
  function buildInventoryPayload(store, projectIds, extra = {}) {
    const ageMs = store.fetchedAt ? nowFn() - Date.parse(store.fetchedAt) : Infinity;
    return {
      projectIds,
      fetchedAt: store.fetchedAt,
      staleAfterMs: PUBSUB_INVENTORY_STALE_AFTER_MS,
      minRefreshMs: PUBSUB_INVENTORY_MIN_REFRESH_MS,
      nextRefreshInMs: Number.isFinite(ageMs) ? Math.max(0, PUBSUB_INVENTORY_MIN_REFRESH_MS - ageMs) : 0,
      throttled: extra.throttled === true,
      thresholds: { high: PUBSUB_HIGH_BACKLOG, veryHigh: PUBSUB_VERY_HIGH_BACKLOG },
      projects: projectIds.map(
        (id) => store.projects[id] || { projectId: id, name: id, notReadYet: true }
      ),
    };
  }

  /** @type {Promise<any> | null} */
  let inFlightInventory = null;

  /** @param {string[]} projectIds */
  async function refreshInventory(projectIds) {
    const gcpClient = await clients.createGcpClient();
    const previous = readInventoryStore();
    const nowMs = nowFn();
    const result = await collectPubsubInventory(gcpClient, {
      projects: projectIds,
      previous: previous.projects,
      nowMs,
    });
    /** @type {Record<string, any>} */
    const projects = {};
    for (const record of result.projects) projects[record.projectId] = record;
    const store = { fetchedAt: new Date(nowMs).toISOString(), projects };
    writeInventoryStore(store);
    return store;
  }

  /** @param {ReturnType<typeof normalizeTimelineFilters>} filters @param {string} key */
  /**
   * @param {ReturnType<typeof normalizeTimelineFilters>} filters
   * @param {string} key
   * @param {unknown} environments
   */
  async function refreshTimeline(filters, key, environments) {
    let gClient;
    try {
      const gEnv = getGrafanaEnv(installDir, env).env;
      gClient = await clients.createGrafana(gEnv);
      const nowMs = nowFn();
      const result = await collectKubeTimeline(gClient, filters, { nowMs, environments });
      const snapshot = {
        key,
        filters,
        fetchedAt: new Date(nowMs).toISOString(),
        staleAfterMs: KUBE_TIMELINE_STALE_AFTER_MS,
        ...result,
      };
      const store = readTimelineStore();
      writeTimelineStore({ ...store.snapshots, [key]: snapshot });
      return snapshot;
    } finally {
      gClient?.close?.();
    }
  }

  function readWatchState() {
    if (!fs.existsSync(watchStatePath)) {
      return {
        schemaVersion: 1,
        sweepNumber: 0,
        lastSweepAt: null,
        serviceSweepNumber: 0,
        lastServiceSweepAt: null,
        rulesById: {},
        lastSignals: { kubeEvents: [], pubsub: [], sql: [], redis: [], serviceHealth: [], errors: [] },
      };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(watchStatePath, "utf8"));
      return parsed && typeof parsed === "object"
        ? parsed
        : { schemaVersion: 1, sweepNumber: 0, lastSweepAt: null, serviceSweepNumber: 0, lastServiceSweepAt: null, rulesById: {} };
    } catch {
      return { schemaVersion: 1, sweepNumber: 0, lastSweepAt: null, serviceSweepNumber: 0, lastServiceSweepAt: null, rulesById: {} };
    }
  }

  function writeWatchState(next) {
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(watchStatePath, JSON.stringify(next, null, 2) + "\n", "utf8");
  }

  function getScopeAndWatchlist() {
    const settings = readSettingsJson(installDir);
    const defaultOrg = getGrafanaEnv(installDir, env).env.GRAFANA_ORG || "";
    const scope = normalizeScope(settings.observabilityScope, defaultOrg);
    const watchlist = resolveWatchlist(settings);
    return { settings, scope, watchlist };
  }

  /** @type {Promise<any> | null} */
  let inFlightSweep = null;
  /** @type {Promise<any> | null} */
  let inFlightServiceSweep = null;

  function buildSnapshotPayload(watchState, overrides = {}) {
    const { scope, watchlist } = getScopeAndWatchlist();
    const sig = watchState.lastSignals || {};
    const rules = Object.values(watchState.rulesById || {}).sort((a, b) => {
      const rank = { FIRING: 0, INVESTIGATING: 1, MUTED: 2, NO_DATA: 3, OK: 4 };
      // New problems first: chronic (long known) firing rules sort after fresh ones.
      const ra = (rank[a?.state] ?? 9) + (a?.chronic ? 0.5 : 0);
      const rb = (rank[b?.state] ?? 9) + (b?.chronic ? 0.5 : 0);
      if (ra !== rb) return ra - rb;
      return String(a?.service || "").localeCompare(String(b?.service || ""));
    });
    return {
      sweepNumber: Number(watchState.sweepNumber || 0),
      lastSweepAt: watchState.lastSweepAt || null,
      serviceSweepNumber: Number(watchState.serviceSweepNumber || 0),
      lastServiceSweepAt: watchState.lastServiceSweepAt || null,
      scope,
      watchlist,
      rules,
      kubeEvents: Array.isArray(sig.kubeEvents) ? sig.kubeEvents : [],
      pubsub: Array.isArray(sig.pubsub) ? sig.pubsub : [],
      sql: Array.isArray(sig.sql) ? sig.sql : [],
      redis: Array.isArray(sig.redis) ? sig.redis : [],
      serviceHealth: Array.isArray(sig.serviceHealth) ? sig.serviceHealth : [],
      errors: Array.isArray(sig.errors) ? sig.errors : [],
      // Queries that failed or came back partial in the last sweep of each track.
      gaps: [
        ...(Array.isArray(sig.coreGaps) ? sig.coreGaps : []),
        ...(Array.isArray(sig.serviceGaps) ? sig.serviceGaps : []),
      ],
      noDataNamespaces: Array.isArray(sig.noDataNamespaces) ? sig.noDataNamespaces : [],
      inFlight: Boolean(inFlightSweep),
      inFlightServices: Boolean(inFlightServiceSweep),
      ...overrides,
    };
  }

  /**
   * Run either the lightweight Core Sweep (`kubeEvents`, `alerts`, `redis`, `pubsub`, `sql`)
   * or the explicit Service Health Sweep (`services`) independently.
   * @param {"core" | "services"} track
   * @param {any} bodyOverride
   */
  async function runSweepOnce(track, bodyOverride) {
    const isCore = track === "core";
    const isServices = track === "services";
    const { scope, watchlist } = getScopeAndWatchlist();
    const effectiveScope =
      bodyOverride &&
      typeof bodyOverride === "object" &&
      (bodyOverride.namespaces ||
        bodyOverride.gcpProjects ||
        bodyOverride.serviceHealthServices ||
        bodyOverride.serviceHealthWindow !== undefined ||
        bodyOverride.org !== undefined)
        ? normalizeScope({ ...scope, ...bodyOverride }, scope.org)
        : scope;
    const serviceTargets = isServices
      ? resolveServiceHealthTargets(effectiveScope, watchlist)
      : [];

    const errors = [];
    /** Whole sweep parts that could not run; rules they feed keep their last state. */
    /** @type {Array<{ source: string, status: "failed" | "partial", detail: string }>} */
    const skippedGaps = [];
    let grafanaResult = { kubeEvents: [], redis: [], grafanaAlerts: [], errors: [], gaps: [], noDataNamespaces: [] };
    let svcHealthResult = { services: [], errors: [], gaps: [] };
    let gcpResult = { pubsub: [], sql: [], errors: [], gaps: [] };

    const tasks = [];
    /** Kept open after the signal reads for the deploy lookup; closed at the end of the sweep. @type {any} */
    let gClient;

    try {
      if (isCore || serviceTargets.length > 0) {
        tasks.push(
          (async () => {
            try {
              const gEnv = getGrafanaEnv(installDir, env).env;
              gClient = await clients.createGrafana(gEnv);
              const org = effectiveScope.org || undefined;
              if (isCore) {
                grafanaResult = await collectGrafanaSignals(gClient, {
                  org,
                  namespaces: effectiveScope.namespaces,
                });
                errors.push(...grafanaResult.errors);
              }
              if (isServices && serviceTargets.length > 0) {
                svcHealthResult = await collectServiceHealthSignals(gClient, {
                  org,
                  services: serviceTargets,
                  namespaces: effectiveScope.namespaces,
                  window: effectiveScope.serviceHealthWindow,
                  environments: effectiveScope.environments,
                  httpMetrics: effectiveScope.httpMetrics,
                });
                errors.push(...svcHealthResult.errors);
              }
            } catch (err) {
              if ((isCore && effectiveScope.namespaces.length > 0) || (isServices && serviceTargets.length > 0)) {
                const message = err instanceof Error ? err.message : String(err);
                errors.push(`${isServices ? "Service Health" : "Grafana"} sweep skipped: ${message}`);
                skippedGaps.push({ source: "grafana", status: "failed", detail: message.slice(0, 300) });
              }
            }
          })()
        );
      }

      if (isCore && effectiveScope.gcpProjects.length > 0) {
        tasks.push(
          (async () => {
            try {
              const gcpClient = await clients.createGcpClient();
              gcpResult = await collectGcpSignals(gcpClient, {
                gcpProjects: effectiveScope.gcpProjects,
              });
              errors.push(...gcpResult.errors);
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              errors.push(`GCP sweep skipped: ${message}`);
              skippedGaps.push({ source: "gcp", status: "failed", detail: message.slice(0, 300) });
            }
          })()
        );
      }

      await Promise.all(tasks);

      const nowMs = nowFn();
      const prevState = readWatchState();
      const prevSig = prevState.lastSignals || {};
      const coreGaps = isCore ? [...grafanaResult.gaps, ...gcpResult.gaps, ...skippedGaps] : [];
      const serviceGaps = isServices ? [...svcHealthResult.gaps, ...skippedGaps] : [];
      const evaluated = evaluateSweep({
        prevState,
        includeCore: isCore,
        includeServiceHealth: isServices,
        signals: {
          kubeEvents: grafanaResult.kubeEvents,
          redis: grafanaResult.redis,
          grafanaAlerts: grafanaResult.grafanaAlerts,
          pubsub: gcpResult.pubsub,
          sql: gcpResult.sql,
          serviceHealth: svcHealthResult.services,
          coreGaps,
          serviceGaps,
        },
        nowMs,
        // Persistence needs breached sweeps at least half an interval apart, so manual
        // "Sweep Now" clicks or a sweep right after saving scope cannot fire a rule early.
        minSweepGapMs: Math.max(
          MIN_SWEEP_GAP_MS,
          Math.trunc((effectiveScope.intervalSec * 1000) / 2)
        ),
      });

      // Recent deploys for the rules this sweep evaluated, read only when one of them is active.
      const inTrack = (/** @type {any} */ r) =>
        r.kind === "service" || String(r.id).startsWith("svc:") ? isServices : isCore;
      const trackRules = evaluated.rules.filter(inTrack);
      const activeNamespaces = new Set(
        trackRules
          .filter(
            (r) =>
              r.scopeKind === "ns" &&
              r.scope &&
              r.scope !== "-" &&
              (r.state === "FIRING" || r.state === "INVESTIGATING" || Number(r.consecutiveSweeps || 0) > 0)
          )
          .map((r) => r.scope)
      );
      if (activeNamespaces.size === 0) {
        annotateRecentDeploys(trackRules, [], nowMs);
      } else if (gClient) {
        const { deploys, error } = await collectRecentDeploys(gClient, {
          org: effectiveScope.org || undefined,
          namespaces: Array.from(activeNamespaces),
        });
        if (error) errors.push(`Grafana PromQL (recent deploys): ${error}`);
        else annotateRecentDeploys(trackRules, deploys, nowMs);
      }

      // Keep errors per track so a core sweep does not erase Service Health errors and vice versa.
      const coreErrors = isCore
        ? errors
        : Array.isArray(prevSig.coreErrors)
        ? prevSig.coreErrors
        : [];
      const serviceErrors = isServices
        ? errors
        : Array.isArray(prevSig.serviceErrors)
        ? prevSig.serviceErrors
        : [];
      const nextWatchState = {
        ...evaluated.nextState,
        lastSignals: {
          kubeEvents: isCore ? evaluated.kubeEvents : Array.isArray(prevSig.kubeEvents) ? prevSig.kubeEvents : [],
          pubsub: isCore ? evaluated.pubsub : Array.isArray(prevSig.pubsub) ? prevSig.pubsub : [],
          sql: isCore ? evaluated.sql : Array.isArray(prevSig.sql) ? prevSig.sql : [],
          redis: isCore ? evaluated.redis : Array.isArray(prevSig.redis) ? prevSig.redis : [],
          serviceHealth: isServices
            ? evaluated.serviceHealth
            : Array.isArray(prevSig.serviceHealth)
            ? prevSig.serviceHealth
            : [],
          coreErrors,
          serviceErrors,
          errors: [...coreErrors, ...serviceErrors],
          coreGaps: isCore ? coreGaps : Array.isArray(prevSig.coreGaps) ? prevSig.coreGaps : [],
          serviceGaps: isServices ? serviceGaps : Array.isArray(prevSig.serviceGaps) ? prevSig.serviceGaps : [],
          noDataNamespaces: isCore
            ? grafanaResult.noDataNamespaces
            : Array.isArray(prevSig.noDataNamespaces)
            ? prevSig.noDataNamespaces
            : [],
        },
      };
      writeWatchState(nextWatchState);
      return buildSnapshotPayload(nextWatchState, {
        newlyEligibleRules: evaluated.newlyEligibleRules,
      });
    } finally {
      gClient?.close?.();
    }
  }

  /** @returns {Promise<boolean>} */
  return async function handle(req, res, { method, pathname, reqUrl }) {
    if (method === "GET" && pathname === "/api/observability/config") {
      const { scope, watchlist } = getScopeAndWatchlist();
      return sendJson(res, 200, { scope, watchlist, defaultEnvironments: DEFAULT_ENVIRONMENT_RULES });
    }

    if (method === "PUT" && pathname === "/api/observability/config") {
      const body = await readJsonBody(req);
      const existing = readSettingsJson(installDir);
      const defaultOrg = getGrafanaEnv(installDir, env).env.GRAFANA_ORG || "";
      const prevScope = normalizeScope(existing.observabilityScope, defaultOrg);
      const nextScope = normalizeScope({ ...prevScope, ...(body || {}) }, defaultOrg);
      writeSettingsJson(installDir, {
        ...existing,
        schemaVersion: existing.schemaVersion || 1,
        observabilityScope: nextScope,
      });
      return sendJson(res, 200, {
        scope: nextScope,
        watchlist: resolveWatchlist(existing),
      });
    }

    if (method === "GET" && pathname === "/api/observability/watchlist") {
      const { watchlist } = getScopeAndWatchlist();
      return sendJson(res, 200, { watchlist });
    }

    if (method === "PUT" && pathname === "/api/observability/watchlist") {
      const body = await readJsonBody(req);
      const name = String(body?.name || "").trim();
      if (!name) {
        return sendJson(res, 400, { error: "Service or resource name is required." });
      }
      const kind = String(body?.kind || "k8s").trim().toLowerCase();
      if (!VALID_WATCH_KINDS.has(kind)) {
        return sendJson(res, 400, {
          error: "Invalid kind. Use one of: k8s, pubsub, sql, redis.",
        });
      }
      const item = normalizeWatchItem({
        name,
        kind,
        scope: body?.scope,
        repo: body?.repo,
        origin: body?.origin || "manual",
        updatedAt: new Date(nowFn()).toISOString(),
      });
      const existing = readSettingsJson(installDir);
      const current = resolveWatchlist(existing);
      const nextList = [item, ...current.filter((w) => w.id !== item.id)];
      writeSettingsJson(installDir, {
        ...existing,
        schemaVersion: existing.schemaVersion || 1,
        watchlistServices: nextList,
      });
      return sendJson(res, 200, { item, watchlist: nextList });
    }

    const delWatchMatch =
      method === "DELETE"
        ? pathname.match(/^\/api\/observability\/watchlist\/([^/]+)$/)
        : null;
    if (delWatchMatch) {
      const targetId = decodeURIComponent(delWatchMatch[1]).toLowerCase();
      const existing = readSettingsJson(installDir);
      const current = resolveWatchlist(existing);
      const nextList = current.filter(
        (w) => w.id.toLowerCase() !== targetId && w.name.toLowerCase() !== targetId
      );
      writeSettingsJson(installDir, {
        ...existing,
        schemaVersion: existing.schemaVersion || 1,
        watchlistServices: nextList,
      });
      return sendJson(res, 200, { watchlist: nextList });
    }

    if (method === "GET" && pathname === "/api/observability/discover") {
      const defaultOrg = getGrafanaEnv(installDir, env).env.GRAFANA_ORG || "";
      const orgParam = (reqUrl.searchParams.get("org") || defaultOrg).trim() || undefined;
      /** @type {any[]} */
      let orgs = [];
      /** @type {string[]} */
      let namespaces = [];
      /** @type {any[]} */
      let gcpProjects = [];
      /** @type {string[]} */
      const errors = [];

      const [grafRes, gcpRes] = await Promise.allSettled([
        (async () => {
          let gClient;
          try {
            const gEnv = getGrafanaEnv(installDir, env).env;
            gClient = await clients.createGrafana(gEnv);
            orgs = await gClient.listOrgs();
            let nsVec = [];
            try {
              const nsResp = await gClient.queryPrometheus({
                org: orgParam,
                query: "group by (namespace) (kube_namespace_status_phase)",
              });
              nsVec = extractPromVector(nsResp);
            } catch {
              const podResp = await gClient.queryPrometheus({
                org: orgParam,
                query: "group by (namespace) (kube_pod_info)",
              });
              nsVec = extractPromVector(podResp);
            }
            if (nsVec.length === 0) {
              const podResp = await gClient.queryPrometheus({
                org: orgParam,
                query: "group by (namespace) (kube_pod_info)",
              });
              nsVec = extractPromVector(podResp);
            }
            const nsSet = new Set();
            for (const row of nsVec) {
              const ns = String(row.metric?.namespace || "").trim();
              if (ns) nsSet.add(ns);
            }
            namespaces = Array.from(nsSet).sort((a, b) => a.localeCompare(b));
          } finally {
            gClient?.close?.();
          }
        })(),
        (async () => {
          const gcpClient = await clients.createGcpClient();
          const projResp = await gcpClient.listProjects({ pageSize: 50 });
          gcpProjects = (projResp?.projects || []).map((p) => ({
            projectId: p.projectId || "",
            name: p.name || p.projectId || "",
          })).filter((p) => p.projectId);
        })(),
      ]);

      if (grafRes.status === "rejected") {
        errors.push(
          `Grafana discovery: ${grafRes.reason?.message || String(grafRes.reason)}`
        );
      }
      if (gcpRes.status === "rejected") {
        errors.push(
          `GCP discovery: ${gcpRes.reason?.message || String(gcpRes.reason)}`
        );
      }

      return sendJson(res, 200, { orgs, namespaces, gcpProjects, errors });
    }

    if (method === "GET" && pathname === "/api/observability/discover-services") {
      const { settings, scope, watchlist } = getScopeAndWatchlist();
      const orgParam =
        (reqUrl.searchParams.get("org") || scope.org || "").trim() || undefined;
      const nsList = scope.namespaces;
      const nsRe = escapePromRegex(nsList);
      const errors = [];
      /** @type {Map<string, { name: string, namespace: string }>} */
      const svcMap = new Map();
      const addSvc = (rawName, rawNs) => {
        const name = String(rawName || "").trim();
        const namespace = String(rawNs || "").trim();
        if (!name || INFRA_SIDECAR_CONTAINERS.has(name.toLowerCase())) return;
        const key = `${name}:${namespace}`;
        if (!svcMap.has(key)) svcMap.set(key, { name, namespace });
      };

      for (const w of watchlist) {
        if (w?.kind === "k8s") addSvc(w.name, w.scope || "");
      }
      for (const prof of Array.isArray(settings?.postDeployProfiles)
        ? settings.postDeployProfiles
        : []) {
        addSvc(prof?.service, prof?.env || "");
      }

      let gClient;
      try {
        const gEnv = getGrafanaEnv(installDir, env).env;
        gClient = await clients.createGrafana(gEnv);
        const promQuery = nsRe
          ? `group by (namespace, container) (kube_pod_container_info{namespace=~"${nsRe}"})`
          : "group by (namespace, container) (kube_pod_container_info)";
        const resp = await gClient.queryPrometheus({ org: orgParam, query: promQuery });
        for (const row of extractPromVector(resp)) {
          addSvc(row.metric?.container, row.metric?.namespace);
        }
      } catch (err) {
        errors.push(
          `Service discovery: ${err instanceof Error ? err.message : String(err)}`
        );
      } finally {
        gClient?.close?.();
      }

      const services = Array.from(svcMap.values()).sort(
        (a, b) => a.name.localeCompare(b.name) || a.namespace.localeCompare(b.namespace)
      );
      return sendJson(res, 200, { services, errors });
    }

    if (method === "GET" && pathname === "/api/observability/pubsub-inventory") {
      return sendJson(res, 200, buildInventoryPayload(readInventoryStore(), inventoryProjectIds()));
    }

    if (method === "POST" && pathname === "/api/observability/pubsub-inventory/refresh") {
      const projectIds = inventoryProjectIds();
      const store = readInventoryStore();
      const ageMs = store.fetchedAt ? nowFn() - Date.parse(store.fetchedAt) : Infinity;
      const allRead = projectIds.every((id) => store.projects[id]);
      // Protect Google quotas: one refresh a minute, unless a newly scoped project was never read.
      if (allRead && ageMs < PUBSUB_INVENTORY_MIN_REFRESH_MS) {
        return sendJson(res, 200, buildInventoryPayload(store, projectIds, { throttled: true }));
      }
      if (!inFlightInventory) {
        inFlightInventory = refreshInventory(projectIds).finally(() => {
          inFlightInventory = null;
        });
      }
      try {
        const next = await inFlightInventory;
        return sendJson(res, 200, buildInventoryPayload(next, projectIds));
      } catch (err) {
        return sendJson(res, 502, {
          ...buildInventoryPayload(store, projectIds),
          error: `Pub/Sub inventory refresh failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    if (method === "GET" && pathname === "/api/observability/kube-timeline/options") {
      const { scope } = getScopeAndWatchlist();
      /** @type {Array<{ orgId: number, name: string }>} */
      let orgs = [];
      const errors = [];
      let gClient;
      try {
        gClient = await clients.createGrafana(getGrafanaEnv(installDir, env).env);
        orgs = (await gClient.listOrgs()).map((o) => ({ orgId: o.orgId, name: o.name }));
      } catch (err) {
        errors.push(`Grafana orgs: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        gClient?.close?.();
      }
      // A configured org name is mapped to its id so it matches the org checkboxes.
      const byName = orgs.find((o) => o.name.toLowerCase() === scope.org.toLowerCase());
      const defaults = normalizeTimelineFilters(
        { namespaces: scope.namespaces },
        byName ? String(byName.orgId) : scope.org
      );
      return sendJson(res, 200, {
        orgs,
        defaults,
        kinds: TIMELINE_KINDS,
        environments: scope.environments.map((r) => r.name),
        rangeHours: TIMELINE_RANGE_HOURS,
        minRefreshMs: KUBE_TIMELINE_MIN_REFRESH_MS,
        errors,
      });
    }

    if (method === "POST" && pathname === "/api/observability/kube-timeline") {
      const body = await readJsonBody(req);
      const { scope } = getScopeAndWatchlist();
      const filters = normalizeTimelineFilters(body?.filters, scope.org);
      const key = timelineFilterKey(filters);
      // Rows are re-tagged with the current environment rules, so editing them needs no refresh.
      /** @param {any} snap */
      const tagged = (snap) =>
        snap
          ? { ...snap, rows: applyEnvironments((snap.rows || []).map((r) => ({ ...r })), scope.environments) }
          : snap;
      const cached = readTimelineStore().snapshots[key] || null;
      const ageMs = cached ? nowFn() - Date.parse(cached.fetchedAt || "") : Infinity;
      const wantsRefresh = body?.refresh === true;
      // Protect a rate-limited Grafana: refreshes of the same filters are spaced out.
      if (!wantsRefresh || (cached && ageMs < KUBE_TIMELINE_MIN_REFRESH_MS)) {
        return sendJson(res, 200, {
          filters,
          snapshot: tagged(cached),
          throttled: wantsRefresh,
          nextRefreshInMs: cached ? Math.max(0, KUBE_TIMELINE_MIN_REFRESH_MS - ageMs) : 0,
        });
      }
      let pending = inFlightTimelines.get(key);
      if (!pending) {
        pending = refreshTimeline(filters, key, scope.environments).finally(() => inFlightTimelines.delete(key));
        inFlightTimelines.set(key, pending);
      }
      try {
        const snapshot = await pending;
        return sendJson(res, 200, {
          filters,
          snapshot: tagged(snapshot),
          throttled: false,
          nextRefreshInMs: KUBE_TIMELINE_MIN_REFRESH_MS,
        });
      } catch (err) {
        return sendJson(res, 502, {
          error: `Kube timeline refresh failed: ${err instanceof Error ? err.message : String(err)}`,
          filters,
          snapshot: tagged(cached),
        });
      }
    }

    if (method === "GET" && pathname === "/api/observability/state") {
      return sendJson(res, 200, buildSnapshotPayload(readWatchState()));
    }

    if (method === "POST" && pathname === "/api/observability/sweep") {
      const body = await readJsonBody(req);
      if (!inFlightSweep) {
        inFlightSweep = runSweepOnce("core", body).finally(() => {
          inFlightSweep = null;
        });
      }
      const snapshot = await inFlightSweep;
      return sendJson(res, 200, snapshot);
    }

    if (method === "POST" && pathname === "/api/observability/sweep-services") {
      const body = await readJsonBody(req);
      if (!inFlightServiceSweep) {
        inFlightServiceSweep = runSweepOnce("services", body).finally(() => {
          inFlightServiceSweep = null;
        });
      }
      const snapshot = await inFlightServiceSweep;
      return sendJson(res, 200, snapshot);
    }

    const ruleActionMatch =
      method === "POST"
        ? pathname.match(/^\/api\/observability\/rules\/([^/]+)\/action$/)
        : null;
    if (ruleActionMatch) {
      const ruleId = decodeURIComponent(ruleActionMatch[1]);
      const body = await readJsonBody(req);
      const action = String(body?.action || "").trim().toLowerCase();
      const validActions = new Set(["mute", "unmute", "resolve", "link-session"]);
      if (!validActions.has(action)) {
        return sendJson(res, 400, {
          error: "Invalid rule action. Use mute, unmute, resolve, or link-session.",
        });
      }

      const watchState = readWatchState();
      const rulesById =
        watchState.rulesById && typeof watchState.rulesById === "object"
          ? { ...watchState.rulesById }
          : {};
      const existingRule = rulesById[ruleId];
      if (!existingRule) {
        return sendJson(res, 404, { error: `Rule not found: ${ruleId}` });
      }

      const nowMs = nowFn();
      const updated = { ...existingRule };
      if (action === "mute") {
        const mins = Math.min(1440, Math.max(5, Number(body?.durationMinutes) || 60));
        updated.mutedUntil = nowMs + mins * 60_000;
        updated.state = "MUTED";
        updated.cooldownNote = `Muted (${mins}m left)`;
      } else if (action === "unmute") {
        updated.mutedUntil = 0;
        updated.state = updated.consecutiveSweeps >= (updated.requiredSweeps || 1) ? "FIRING" : "OK";
        updated.cooldownNote = updated.state === "FIRING" ? "Eligible for AI trigger" : "Nominal";
      } else if (action === "resolve") {
        updated.mutedUntil = 0;
        updated.consecutiveSweeps = 0;
        updated.state = "OK";
        updated.cooldownNote = "Marked resolved";
      } else if (action === "link-session") {
        const sessionId = String(body?.sessionId || "").trim();
        updated.state = "INVESTIGATING";
        updated.lastTriggeredAt = nowMs;
        updated.lastSessionId = sessionId || updated.lastSessionId || null;
        updated.cooldownNote = sessionId
          ? `Investigating (${sessionId})`
          : "Layer 2 running";
      }

      rulesById[ruleId] = updated;
      const nextWatchState = { ...watchState, rulesById };
      writeWatchState(nextWatchState);
      return sendJson(res, 200, buildSnapshotPayload(nextWatchState));
    }

    return false;
  };
}
