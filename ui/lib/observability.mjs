// @ts-check

export const VALID_WATCH_KINDS = new Set(["k8s", "pubsub", "sql", "redis"]);
export const VALID_IDENTIFIER_RE = /^[a-zA-Z0-9._-]+$/;
export const DEFAULT_COOLDOWN_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_SIGNAL_AGE_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Return true when an event timestamp is absent/unparseable or within `maxAgeMs` of `nowMs`.
 * @param {unknown} rawDate
 * @param {number} nowMs
 * @param {number} maxAgeMs
 */
function isWithinSignalWindow(rawDate, nowMs, maxAgeMs) {
  if (!rawDate || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return true;
  const parsed = Date.parse(String(rawDate));
  if (!Number.isFinite(parsed)) return true;
  return nowMs - parsed <= maxAgeMs;
}

/** @param {string} kind @param {string} name */
export function makeWatchId(kind, name) {
  const safeKind = VALID_WATCH_KINDS.has(kind) ? kind : "k8s";
  return `${safeKind}:${String(name || "").trim()}`
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96);
}

/**
 * Validate and deduplicate identifier lists (namespaces or GCP projects).
 * @param {unknown} list
 * @returns {string[]}
 */
function normalizeIdentifierList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const val = String(raw || "").trim();
    if (!val || !VALID_IDENTIFIER_RE.test(val) || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

/**
 * Normalize persisted observability scope settings.
 * @param {any} raw
 * @param {string} [fallbackOrg]
 */
export function normalizeScope(raw, fallbackOrg = "") {
  const src = raw && typeof raw === "object" ? raw : {};
  const intervalRaw = Number(src.intervalSec);
  const intervalSec = Number.isFinite(intervalRaw)
    ? Math.min(3600, Math.max(60, Math.trunc(intervalRaw)))
    : 300;
  return {
    org: String(src.org || fallbackOrg || "").trim(),
    namespaces: normalizeIdentifierList(src.namespaces),
    gcpProjects: normalizeIdentifierList(src.gcpProjects),
    watchlistOnly: src.watchlistOnly === true,
    intervalSec,
    adaptiveOnFiring: src.adaptiveOnFiring === true,
    autoTriggerAi: src.autoTriggerAi === true,
  };
}

/**
 * Normalize one watchlist entry. Returns null when name is blank.
 * @param {any} raw
 */
export function normalizeWatchItem(raw) {
  const name = String(raw?.name || "").trim();
  if (!name) return null;
  const kindRaw = String(raw?.kind || "k8s").trim().toLowerCase();
  const kind = VALID_WATCH_KINDS.has(kindRaw) ? kindRaw : "k8s";
  return {
    id: makeWatchId(kind, name),
    name,
    kind,
    scope: String(raw?.scope || "").trim(),
    repo: String(raw?.repo || "").trim(),
    origin: String(raw?.origin || "manual").trim() || "manual",
    updatedAt: String(raw?.updatedAt || new Date().toISOString()),
  };
}

/**
 * Read watchlistServices from settings.local.json, auto-seeding from postDeployProfiles on first run.
 * @param {any} settingsData
 */
export function resolveWatchlist(settingsData) {
  if (Array.isArray(settingsData?.watchlistServices)) {
    return settingsData.watchlistServices
      .map(normalizeWatchItem)
      .filter(Boolean);
  }
  const profiles = Array.isArray(settingsData?.postDeployProfiles)
    ? settingsData.postDeployProfiles
    : [];
  const seeded = [];
  const seenIds = new Set();
  for (const prof of profiles) {
    const name = String(prof?.service || "").trim();
    if (!name) continue;
    const item = normalizeWatchItem({
      name,
      kind: "k8s",
      scope: String(prof?.env || "prod").trim(),
      repo: "",
      origin: "postDeployProfiles",
      updatedAt: prof?.updatedAt || new Date().toISOString(),
    });
    if (item && !seenIds.has(item.id)) {
      seenIds.add(item.id);
      seeded.push(item);
    }
  }
  return seeded;
}

/**
 * Build a safe PromQL alternation regex from pre-validated identifiers.
 * @param {string[]} values
 * @returns {string}
 */
export function escapePromRegex(values) {
  const valid = normalizeIdentifierList(values);
  return valid.map((v) => v.replace(/\./g, "\\\\.")).join("|");
}

/**
 * Extract instant/range samples cleanly from a Grafana Prometheus API response.
 * @param {any} resp
 * @returns {Array<{ metric: Record<string, string>, value: number }>}
 */
export function extractPromVector(resp) {
  const rawList = Array.isArray(resp?.data?.result) ? resp.data.result : [];
  const out = [];
  for (const item of rawList) {
    const metric =
      item?.metric && typeof item.metric === "object" ? item.metric : {};
    let rawVal = null;
    if (Array.isArray(item?.value) && item.value.length >= 2) {
      rawVal = item.value[1];
    } else if (Array.isArray(item?.values) && item.values.length > 0) {
      const last = item.values[item.values.length - 1];
      if (Array.isArray(last) && last.length >= 2) rawVal = last[1];
    }
    const num = Number(rawVal);
    if (!Number.isFinite(num)) continue;
    out.push({ metric, value: num });
  }
  return out;
}

/**
 * Fetch deterministic Kubernetes, Redis, and Alert signals via Grafana Thanos/Alerts.
 * @param {any} grafanaClient
 * @param {{ org?: string, namespaces?: string[] }} opts
 */
export async function collectGrafanaSignals(grafanaClient, opts = {}) {
  const org = opts.org ? String(opts.org).trim() : undefined;
  const namespaces = normalizeIdentifierList(opts.namespaces);
  const errors = [];
  /** @type {any[]} */
  const kubeEvents = [];
  /** @type {any[]} */
  const redis = [];
  /** @type {any[]} */
  const grafanaAlerts = [];

  if (!grafanaClient) {
    return { kubeEvents, redis, grafanaAlerts, errors };
  }

  const nsRe = escapePromRegex(namespaces);
  const promJobs = nsRe
    ? [
        {
          key: "restarts",
          fn: () =>
            grafanaClient.queryPrometheus({
              org,
              query: `sum by (namespace, pod, container) (increase(kube_pod_container_status_restarts_total{namespace=~"${nsRe}"}[6h])) > 0`,
            }),
        },
        {
          key: "waiting",
          fn: () =>
            grafanaClient.queryPrometheus({
              org,
              query: `max by (namespace, pod, container, reason) (kube_pod_container_status_waiting_reason{namespace=~"${nsRe}", reason=~"CrashLoopBackOff|ErrImagePull|ImagePullBackOff|CreateContainerConfigError"} == 1)`,
            }),
        },
        {
          key: "oom",
          fn: () =>
            grafanaClient.queryPrometheus({
              org,
              query: `max by (namespace, pod, container, reason) (kube_pod_container_status_last_terminated_reason{namespace=~"${nsRe}", reason="OOMKilled"} == 1)`,
            }),
        },
        {
          key: "replicaFailure",
          fn: () =>
            grafanaClient.queryPrometheus({
              org,
              query: `max by (namespace, deployment) (kube_deployment_status_condition{namespace=~"${nsRe}", condition="ReplicaFailure", status="true"} == 1)`,
            }),
        },
        {
          key: "lastTermTs",
          fn: () =>
            grafanaClient.queryPrometheus({
              org,
              query: `max by (namespace, pod, container) (kube_pod_container_status_last_terminated_timestamp_seconds{namespace=~"${nsRe}"}) > 0`,
            }),
        },
        {
          key: "redisMem",
          fn: () =>
            grafanaClient.queryPrometheus({
              org,
              query: `max by (namespace, instance) (redis_memory_used_bytes{namespace=~"${nsRe}"} / clamp_min(redis_memory_max_bytes{namespace=~"${nsRe}"}, 1) * 100)`,
            }),
        },
        {
          key: "redisEvict",
          fn: () =>
            grafanaClient.queryPrometheus({
              org,
              query: `sum by (namespace, instance) (increase(redis_evicted_keys_total{namespace=~"${nsRe}"}[5m]))`,
            }),
        },
      ]
    : [];

  const settled = await Promise.allSettled([
    ...promJobs.map((j) => j.fn()),
    grafanaClient.listAlerts({ org, state: "alerting", limit: 30 }),
  ]);

  const promResults = {};
  for (let i = 0; i < promJobs.length; i += 1) {
    const res = settled[i];
    if (res.status === "fulfilled") {
      promResults[promJobs[i].key] = res.value;
    } else {
      errors.push(
        `Grafana PromQL (${promJobs[i].key}): ${res.reason?.message || String(res.reason)}`
      );
    }
  }

  const alertsRes = settled[promJobs.length];
  if (alertsRes.status === "fulfilled" && Array.isArray(alertsRes.value)) {
    for (const a of alertsRes.value) {
      grafanaAlerts.push({
        id: a.id,
        name: String(a.name || "Grafana Alert"),
        state: String(a.state || "alerting"),
        dashboardUid: a.dashboardUid || "",
        newStateDate: a.newStateDate || "",
        executionError: a.executionError || "",
        url: a.url || "",
      });
    }
  } else if (alertsRes.status === "rejected") {
    errors.push(
      `Grafana alerts: ${alertsRes.reason?.message || String(alertsRes.reason)}`
    );
  }

  const termTsMap = new Map();
  if (promResults.lastTermTs) {
    for (const { metric, value } of extractPromVector(promResults.lastTermTs)) {
      if (value <= 1_000_000_000) continue;
      const iso = new Date(Math.round(value * 1000)).toISOString();
      const ns = metric.namespace || "";
      const pod = metric.pod || "";
      const container = metric.container || "";
      if (pod && container) termTsMap.set(`${ns}:${pod}:${container}`, iso);
      if (pod && !termTsMap.has(`${ns}:${pod}`)) termTsMap.set(`${ns}:${pod}`, iso);
    }
  }
  const lookupTermIso = (metric) => {
    const ns = metric.namespace || "";
    const pod = metric.pod || "";
    const container = metric.container || "";
    return (
      termTsMap.get(`${ns}:${pod}:${container}`) ||
      termTsMap.get(`${ns}:${pod}`) ||
      null
    );
  };

  const seenKube = new Set();
  const pushKubeEvent = (ev) => {
    const key = `${ev.kind}:${ev.namespace}:${ev.workload}:${ev.pod}`;
    if (seenKube.has(key)) return;
    seenKube.add(key);
    kubeEvents.push(ev);
  };

  if (promResults.replicaFailure) {
    const exploreUrl = promResults.replicaFailure.exploreUrl || "";
    for (const { metric, value } of extractPromVector(promResults.replicaFailure)) {
      const namespace = metric.namespace || "";
      const deployment = metric.deployment || "unknown";
      pushKubeEvent({
        kind: "ReplicaFailure",
        namespace,
        workload: deployment,
        pod: deployment,
        restarts: 0,
        value,
        eventTime: null,
        details: `Deployment ${deployment} ReplicaFailure=true`,
        exploreUrl,
      });
    }
  }

  if (promResults.waiting) {
    const exploreUrl = promResults.waiting.exploreUrl || "";
    for (const { metric, value } of extractPromVector(promResults.waiting)) {
      const reason = metric.reason || "Waiting";
      const namespace = metric.namespace || "";
      const workload = metric.container || metric.pod || "unknown";
      pushKubeEvent({
        kind: reason,
        namespace,
        workload,
        pod: metric.pod || "",
        restarts: 0,
        value,
        eventTime: lookupTermIso(metric),
        details: `${metric.pod || workload} waiting: ${reason}`,
        exploreUrl,
      });
    }
  }

  if (promResults.oom) {
    const exploreUrl = promResults.oom.exploreUrl || "";
    for (const { metric, value } of extractPromVector(promResults.oom)) {
      const namespace = metric.namespace || "";
      const workload = metric.container || metric.pod || "unknown";
      pushKubeEvent({
        kind: "OOMKilled",
        namespace,
        workload,
        pod: metric.pod || "",
        restarts: 0,
        value,
        eventTime: lookupTermIso(metric),
        details: `${metric.pod || workload} last terminated: OOMKilled`,
        exploreUrl,
      });
    }
  }

  if (promResults.restarts) {
    const exploreUrl = promResults.restarts.exploreUrl || "";
    for (const { metric, value } of extractPromVector(promResults.restarts)) {
      const count = Math.round(value * 10) / 10;
      const namespace = metric.namespace || "";
      const workload = metric.container || metric.pod || "unknown";
      pushKubeEvent({
        kind: "Restart",
        namespace,
        workload,
        pod: metric.pod || "",
        restarts: count,
        value: count,
        eventTime: lookupTermIso(metric),
        details: `${count} restart(s) in 6h (${metric.pod || workload})`,
        exploreUrl,
      });
    }
  }

  const redisMap = new Map();
  if (promResults.redisMem) {
    for (const { metric, value } of extractPromVector(promResults.redisMem)) {
      const namespace = metric.namespace || "";
      const name = metric.instance || metric.pod || "redis";
      const key = `${namespace}:${name}`;
      const entry = redisMap.get(key) || {
        namespace,
        name,
        memoryPct: null,
        evictions5m: 0,
      };
      entry.memoryPct = Math.round(value * 10) / 10;
      redisMap.set(key, entry);
    }
  }
  if (promResults.redisEvict) {
    for (const { metric, value } of extractPromVector(promResults.redisEvict)) {
      const namespace = metric.namespace || "";
      const name = metric.instance || metric.pod || "redis";
      const key = `${namespace}:${name}`;
      const entry = redisMap.get(key) || {
        namespace,
        name,
        memoryPct: null,
        evictions5m: 0,
      };
      entry.evictions5m = Math.round(value);
      redisMap.set(key, entry);
    }
  }
  for (const entry of redisMap.values()) {
    redis.push(entry);
  }

  return { kubeEvents, redis, grafanaAlerts, errors };
}

/**
 * Fetch deterministic Pub/Sub and Cloud SQL signals via GCP Monitoring / SQL Admin.
 * @param {any} gcpClient
 * @param {{ gcpProjects?: string[] }} opts
 */
export async function collectGcpSignals(gcpClient, opts = {}) {
  const projects = normalizeIdentifierList(opts.gcpProjects).slice(0, 15);
  const errors = [];
  /** @type {any[]} */
  const pubsub = [];
  /** @type {any[]} */
  const sql = [];

  if (!gcpClient || projects.length === 0) {
    return { pubsub, sql, errors };
  }

  await Promise.all(
    projects.map(async (projectId) => {
      const [undelivRes, ageRes, sqlListRes, sqlCpuRes, sqlConnRes] =
        await Promise.allSettled([
          gcpClient.fetchMetrics({
            projectId,
            filter:
              'metric.type = "pubsub.googleapis.com/subscription/num_undelivered_messages"',
            rangeMinutes: 15,
            aligner: "ALIGN_MEAN",
          }),
          gcpClient.fetchMetrics({
            projectId,
            filter:
              'metric.type = "pubsub.googleapis.com/subscription/oldest_unacked_message_age"',
            rangeMinutes: 15,
            aligner: "ALIGN_MAX",
          }),
          gcpClient.listCloudSqlInstances(projectId),
          gcpClient.fetchMetrics({
            projectId,
            filter:
              'metric.type = "cloudsql.googleapis.com/database/cpu/utilization"',
            rangeMinutes: 15,
            aligner: "ALIGN_MEAN",
          }),
          gcpClient.fetchMetrics({
            projectId,
            filter:
              'metric.type = "cloudsql.googleapis.com/database/network/connections"',
            rangeMinutes: 15,
            aligner: "ALIGN_MEAN",
          }),
        ]);

      const subMap = new Map();
      const getSubEntry = (sub) => {
        const key = `${projectId}:${sub}`;
        if (!subMap.has(key)) {
          subMap.set(key, {
            project: projectId,
            subscription: sub,
            undelivered: 0,
            oldestUnackedSec: 0,
          });
        }
        return subMap.get(key);
      };

      if (undelivRes.status === "fulfilled") {
        for (const s of undelivRes.value?.series || []) {
          const sub =
            s.resourceLabels?.subscription_id ||
            s.metricLabels?.subscription_id ||
            "";
          if (!sub) continue;
          const entry = getSubEntry(sub);
          const val = s.summary?.latest ?? s.summary?.avg ?? 0;
          entry.undelivered = Math.max(0, Math.round(Number(val) || 0));
        }
      } else {
        errors.push(
          `GCP Pub/Sub undelivered (${projectId}): ${undelivRes.reason?.message || String(undelivRes.reason)}`
        );
      }

      if (ageRes.status === "fulfilled") {
        for (const s of ageRes.value?.series || []) {
          const sub =
            s.resourceLabels?.subscription_id ||
            s.metricLabels?.subscription_id ||
            "";
          if (!sub) continue;
          const entry = getSubEntry(sub);
          const val = s.summary?.latest ?? s.summary?.max ?? 0;
          entry.oldestUnackedSec = Math.max(0, Math.round(Number(val) || 0));
        }
      } else {
        errors.push(
          `GCP Pub/Sub unacked age (${projectId}): ${ageRes.reason?.message || String(ageRes.reason)}`
        );
      }

      for (const entry of subMap.values()) {
        pubsub.push(entry);
      }

      const sqlMap = new Map();
      const getSqlEntry = (name) => {
        const key = `${projectId}:${name}`;
        if (!sqlMap.has(key)) {
          sqlMap.set(key, {
            project: projectId,
            name,
            state: "UNKNOWN",
            databaseVersion: "",
            tier: "",
            queryInsightsEnabled: false,
            cpuPct: null,
            connections: null,
          });
        }
        return sqlMap.get(key);
      };

      if (sqlListRes.status === "fulfilled") {
        for (const inst of sqlListRes.value?.instances || []) {
          if (!inst?.name) continue;
          const entry = getSqlEntry(inst.name);
          entry.state = inst.state || "UNKNOWN";
          entry.databaseVersion = inst.databaseVersion || "";
          entry.tier = inst.tier || "";
          entry.queryInsightsEnabled = Boolean(inst.queryInsightsEnabled);
        }
      } else {
        errors.push(
          `GCP Cloud SQL list (${projectId}): ${sqlListRes.reason?.message || String(sqlListRes.reason)}`
        );
      }

      const parseDbName = (series) => {
        const raw = series?.resourceLabels?.database_id || "";
        if (!raw) return "";
        const parts = String(raw).split(":");
        return parts[parts.length - 1] || "";
      };

      if (sqlCpuRes.status === "fulfilled") {
        for (const s of sqlCpuRes.value?.series || []) {
          const name = parseDbName(s);
          if (!name) continue;
          const rawVal = Number(s.summary?.latest ?? s.summary?.avg);
          if (!Number.isFinite(rawVal)) continue;
          const isPercent = s.unit === "%" || s.unit === "10^2.%";
          const pct = !isPercent && rawVal <= 1.5 ? rawVal * 100 : rawVal;
          getSqlEntry(name).cpuPct = Math.round(pct * 10) / 10;
        }
      } else {
        errors.push(
          `GCP Cloud SQL CPU (${projectId}): ${sqlCpuRes.reason?.message || String(sqlCpuRes.reason)}`
        );
      }

      if (sqlConnRes.status === "fulfilled") {
        for (const s of sqlConnRes.value?.series || []) {
          const name = parseDbName(s);
          if (!name) continue;
          const rawVal = Number(s.summary?.latest ?? s.summary?.avg);
          if (!Number.isFinite(rawVal)) continue;
          getSqlEntry(name).connections = Math.round(rawVal);
        }
      } else {
        errors.push(
          `GCP Cloud SQL connections (${projectId}): ${sqlConnRes.reason?.message || String(sqlConnRes.reason)}`
        );
      }

      for (const entry of sqlMap.values()) {
        sql.push(entry);
      }
    })
  );

  return { pubsub, sql, errors };
}

/**
 * Compute 3-sweep direction from numeric history points.
 * @param {number[]} history
 * @returns {"rising" | "draining" | "steady"}
 */
export function computeTrendDirection(history) {
  const pts = history.slice(-3);
  if (pts.length < 2) return "steady";
  const first = pts[0];
  const prev = pts[pts.length - 2];
  const last = pts[pts.length - 1];
  if (last > prev && last >= first) return "rising";
  if (last < prev && last <= first) return "draining";
  return "steady";
}

/**
 * Pure stateful rule evaluator comparing current deterministic sweep against prior state.
 * @param {{ prevState?: any, signals: any, nowMs: number, cooldownMs?: number, maxSignalAgeMs?: number }} params
 */
export function evaluateSweep({
  prevState,
  signals,
  nowMs,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  maxSignalAgeMs = DEFAULT_MAX_SIGNAL_AGE_MS,
}) {
  const prevRulesById =
    prevState?.rulesById && typeof prevState.rulesById === "object"
      ? prevState.rulesById
      : {};
  const sweepNumber = Number(prevState?.sweepNumber || 0) + 1;

  const kubeEvents = (signals?.kubeEvents || [])
    .filter(
      (k) =>
        k?.kind !== "OOMKilled" ||
        isWithinSignalWindow(k?.eventTime, nowMs, maxSignalAgeMs)
    )
    .map((k) => ({ ...k }));
  const pubsub = (signals?.pubsub || []).map((p) => ({ ...p }));
  const sql = (signals?.sql || []).map((s) => ({ ...s }));
  const redis = (signals?.redis || []).map((r) => ({ ...r }));
  const grafanaAlerts = (signals?.grafanaAlerts || [])
    .filter((a) => isWithinSignalWindow(a?.newStateDate, nowMs, maxSignalAgeMs))
    .map((a) => ({ ...a }));

  /** @type {any[]} */
  const candidates = [];

  for (const k of kubeEvents) {
    const isRestart = k.kind === "Restart";
    const id = `k8s:${k.namespace}:${k.workload}:${k.kind}`;
    k.ruleId = id;
    const val = isRestart ? Number(k.restarts || 0) : 1;
    const breached = isRestart ? val >= 3 : true;
    candidates.push({
      id,
      kind: "k8s",
      service: k.workload,
      scope: k.namespace,
      scopeKind: "ns",
      source: "Thanos",
      ruleText: isRestart
        ? `Pod restarts >= 3 in 6h (${k.pod || k.workload})`
        : `Kubernetes ${k.kind} (${k.pod || k.workload})`,
      value: val,
      requiredSweeps: isRestart ? 2 : 1,
      breached,
      suppressedReason: "",
      exploreUrl: k.exploreUrl || "",
      sourceSince: k.eventTime || null,
      symptom: k.details || `${k.kind} in ${k.namespace} for ${k.workload}`,
    });
  }

  for (const p of pubsub) {
    const id = `pubsub:${p.project}:${p.subscription}`;
    p.ruleId = id;
    const prev = prevRulesById[id];
    const nextHist = [...(Array.isArray(prev?.history) ? prev.history : []), p.undelivered].slice(-12);
    const dir = computeTrendDirection(nextHist);
    p.trend = nextHist.slice(-3);
    p.status =
      dir === "rising" && p.undelivered >= 5000
        ? "RISING"
        : dir === "draining" && p.undelivered > 0
        ? "DRAINING"
        : p.undelivered >= 5000
        ? "WARN"
        : "OK";

    const drainingSuppressed =
      p.undelivered >= 5000 && p.oldestUnackedSec < 600 && dir === "draining";
    const breached =
      (p.undelivered >= 5000 && dir !== "draining") ||
      p.oldestUnackedSec >= 600;

    candidates.push({
      id,
      kind: "pubsub",
      service: p.subscription,
      scope: p.project,
      scopeKind: "project",
      source: "GCP Monitoring",
      ruleText: "Pub/Sub undelivered >= 5k (non-draining) or oldest unacked >= 600s",
      value: p.undelivered,
      requiredSweeps: 2,
      breached,
      suppressedReason: drainingSuppressed
        ? "Suppressed (draining trend)"
        : "",
      exploreUrl: "",
      symptom: `Pub/Sub ${p.subscription} in ${p.project}: ${p.undelivered} undelivered, oldest ${p.oldestUnackedSec}s (${dir})`,
    });
  }

  for (const s of sql) {
    const id = `sql:${s.project}:${s.name}`;
    s.ruleId = id;
    const down = Boolean(s.state && s.state !== "UNKNOWN" && s.state !== "RUNNABLE");
    const highCpu = typeof s.cpuPct === "number" && s.cpuPct >= 80;
    const breached = down || highCpu;
    s.warn = breached;
    candidates.push({
      id,
      kind: "sql",
      service: s.name,
      scope: s.project,
      scopeKind: "project",
      source: "GCP Cloud SQL",
      ruleText: "Cloud SQL CPU >= 80% or instance not RUNNABLE",
      value: typeof s.cpuPct === "number" ? s.cpuPct : 0,
      requiredSweeps: down ? 1 : 2,
      breached,
      suppressedReason: "",
      exploreUrl: "",
      symptom: `Cloud SQL ${s.name} (${s.project}): state=${s.state}, cpu=${s.cpuPct ?? "-"}%, conns=${s.connections ?? "-"}`,
    });
  }

  for (const r of redis) {
    const id = `redis:${r.namespace}:${r.name}`;
    r.ruleId = id;
    const highMem = typeof r.memoryPct === "number" && r.memoryPct >= 85;
    const evicting = Number(r.evictions5m || 0) > 0;
    const breached = highMem || evicting;
    r.warn = breached;
    candidates.push({
      id,
      kind: "redis",
      service: r.name,
      scope: r.namespace,
      scopeKind: "ns",
      source: "Thanos Redis",
      ruleText: "Redis memory >= 85% or evictions > 0 in 5m",
      value: typeof r.memoryPct === "number" ? r.memoryPct : Number(r.evictions5m || 0),
      requiredSweeps: 2,
      breached,
      suppressedReason: "",
      exploreUrl: "",
      symptom: `Redis ${r.name} (${r.namespace}): mem=${r.memoryPct ?? "-"}%, evictions5m=${r.evictions5m ?? 0}`,
    });
  }

  for (const a of grafanaAlerts) {
    const id = `alert:${a.id ?? a.name}`;
    candidates.push({
      id,
      kind: "alert",
      service: a.name,
      scope: "grafana",
      scopeKind: "org",
      source: "Grafana Alert",
      ruleText: `Grafana Alerting: ${a.name}`,
      value: 1,
      requiredSweeps: 1,
      breached: true,
      suppressedReason: "",
      exploreUrl: a.url || "",
      sourceSince: a.newStateDate || null,
      symptom: `Grafana alert firing: ${a.name}${a.executionError ? ` (${a.executionError})` : ""}`,
    });
  }

  /** @type {Record<string, any>} */
  const nextRulesById = {};
  /** @type {any[]} */
  const rules = [];
  /** @type {any[]} */
  const newlyEligibleRules = [];

  for (const c of candidates) {
    const prev = prevRulesById[c.id] || {};
    const history = [...(Array.isArray(prev.history) ? prev.history : []), c.value].slice(-12);
    const consecutiveSweeps = c.breached ? Number(prev.consecutiveSweeps || 0) + 1 : 0;
    const isMuted = Boolean(prev.mutedUntil && prev.mutedUntil > nowMs);

    let nextState = "OK";
    if (isMuted) {
      nextState = "MUTED";
    } else if (c.breached && consecutiveSweeps >= c.requiredSweeps) {
      nextState =
        prev.state === "INVESTIGATING" ? "INVESTIGATING" : "FIRING";
    }

    const lastTriggeredAt = Number(prev.lastTriggeredAt || 0);
    const inCooldown = Boolean(
      lastTriggeredAt && nowMs - lastTriggeredAt < cooldownMs
    );
    const eligibleForAi =
      nextState === "FIRING" &&
      prev.state !== "FIRING" &&
      prev.state !== "INVESTIGATING" &&
      !inCooldown;

    let cooldownNote = "Ready";
    if (isMuted) {
      const minsLeft = Math.max(1, Math.ceil((prev.mutedUntil - nowMs) / 60000));
      cooldownNote = `Muted (${minsLeft}m left)`;
    } else if (c.suppressedReason) {
      cooldownNote = c.suppressedReason;
    } else if (nextState === "INVESTIGATING") {
      cooldownNote = prev.lastSessionId
        ? `Investigating (${prev.lastSessionId})`
        : "Layer 2 running";
    } else if (inCooldown) {
      const minsLeft = Math.max(
        1,
        Math.ceil((cooldownMs - (nowMs - lastTriggeredAt)) / 60000)
      );
      cooldownNote = `Cooldown ${minsLeft}m left`;
    } else if (c.breached && consecutiveSweeps < c.requiredSweeps) {
      cooldownNote = `Warming (${consecutiveSweeps}/${c.requiredSweeps} sweeps)`;
    } else if (nextState === "FIRING") {
      cooldownNote = "Eligible for AI trigger";
    } else {
      cooldownNote = "Nominal";
    }

    let firingSince = null;
    if (nextState !== "OK") {
      const parsedSrc = c.sourceSince ? Date.parse(String(c.sourceSince)) : NaN;
      if (Number.isFinite(parsedSrc)) {
        firingSince = new Date(parsedSrc).toISOString();
      } else if (
        prev.firingSince &&
        (prev.state === "FIRING" || prev.state === "INVESTIGATING" || prev.state === "MUTED")
      ) {
        firingSince = prev.firingSince;
      } else {
        firingSince = new Date(nowMs).toISOString();
      }
    }

    const record = {
      id: c.id,
      kind: c.kind,
      service: c.service,
      scope: c.scope,
      scopeKind: c.scopeKind,
      source: c.source,
      ruleText: c.ruleText,
      state: nextState,
      firingSince,
      firstSeenAt: prev.firstSeenAt || new Date(nowMs).toISOString(),
      lastSeenAt: new Date(nowMs).toISOString(),
      history,
      trendText: history.slice(-3).join(" -> "),
      consecutiveSweeps,
      requiredSweeps: c.requiredSweeps,
      persistence: `${Math.min(consecutiveSweeps, c.requiredSweeps)}/${c.requiredSweeps} sweeps`,
      mutedUntil: isMuted ? prev.mutedUntil : 0,
      lastTriggeredAt,
      lastSessionId: prev.lastSessionId || null,
      cooldownNote,
      eligibleForAi,
      exploreUrl: c.exploreUrl,
      symptom: c.symptom,
    };

    nextRulesById[c.id] = record;
    rules.push(record);
    if (eligibleForAi) {
      newlyEligibleRules.push(record);
    }
  }

  for (const k of kubeEvents) {
    const rec = nextRulesById[k.ruleId];
    k.eventTime =
      k.eventTime || rec?.firingSince || rec?.firstSeenAt || new Date(nowMs).toISOString();
  }
  kubeEvents.sort(
    (a, b) => (Date.parse(b.eventTime || "") || 0) - (Date.parse(a.eventTime || "") || 0)
  );

  // Carry over previously muted/investigating rules absent from the current partial sweep
  // so mute/session links survive transient API errors.
  for (const [id, prev] of Object.entries(prevRulesById)) {
    if (nextRulesById[id]) continue;
    const stillMuted = Boolean(prev?.mutedUntil && prev.mutedUntil > nowMs);
    if (stillMuted || prev?.lastSessionId) {
      nextRulesById[id] = {
        ...prev,
        state: stillMuted ? "MUTED" : "OK",
        consecutiveSweeps: 0,
      };
    }
  }

  const nextState = {
    schemaVersion: 1,
    sweepNumber,
    lastSweepAt: new Date(nowMs).toISOString(),
    rulesById: nextRulesById,
  };

  return {
    nextState,
    rules,
    kubeEvents,
    pubsub,
    sql,
    redis,
    newlyEligibleRules,
  };
}
