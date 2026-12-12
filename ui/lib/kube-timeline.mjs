// @ts-check
// Kube Event Timeline: an on-demand, cached view of what happened to pods in a time range
// (restarts, crash loops and image errors, evictions, failed and unschedulable pods, plus
// optional deploy and autoscaler context), read from kube-state-metrics through Grafana.
// It runs a fixed, small set of PromQL instant queries per Grafana org so a refresh stays
// cheap for a rate-limited Grafana.
import {
  VALID_IDENTIFIER_RE,
  escapePromRegex,
  resolveKubeWorkload,
  promWarnings,
  runWithConcurrency,
  workloadFromPod,
} from "./observability.mjs";
import { OTHER_ENVIRONMENT, createEnvironmentClassifier } from "./environments.mjs";

export const TIMELINE_KINDS = [
  "restart",
  "cannotStart",
  "evicted",
  "failed",
  "unschedulable",
  "deploy",
  "autoscaler",
];
export const DEFAULT_TIMELINE_KINDS = ["restart", "cannotStart", "evicted", "failed", "unschedulable"];
// Context kinds explain a restart (a rollout, a scale-down) but are not problems themselves.
export const CONTEXT_TIMELINE_KINDS = new Set(["deploy", "autoscaler"]);
export const TIMELINE_RANGE_HOURS = [1, 6, 24];
export const KUBE_TIMELINE_MIN_REFRESH_MS = 60_000;
export const KUBE_TIMELINE_STALE_AFTER_MS = 15 * 60_000;
export const KUBE_TIMELINE_MAX_SNAPSHOTS = 10;
const MAX_TIMELINE_ORGS = 10;
const MAX_ROW_PODS = 50;
const MAX_LINK_PODS = 10;
const SUBQUERY_STEP = "5m";
const ORG_RE = /^[A-Za-z0-9 ._()&-]{1,64}$/;
const WAITING_REASONS =
  "CrashLoopBackOff|ErrImagePull|ImagePullBackOff|CreateContainerConfigError|CreateContainerError|InvalidImageName";
const HPA_METRICS = "kube_horizontalpodautoscaler_status_desired_replicas|kube_hpa_status_desired_replicas";

export const TIMELINE_KIND_LABELS = {
  restart: "Restart",
  cannotStart: "Cannot start",
  evicted: "Evicted",
  failed: "Failed pod",
  unschedulable: "Unschedulable",
  deploy: "Deploy",
  autoscaler: "Autoscaler",
};

/**
 * Keep known values of `allowed` from `raw`, in the canonical order of `allowed`.
 * @template T
 * @param {unknown} raw
 * @param {T[]} allowed
 * @returns {T[]}
 */
function pickCanonical(raw, allowed) {
  const wanted = new Set(Array.isArray(raw) ? raw.map((v) => String(v)) : []);
  return allowed.filter((v) => wanted.has(String(v)));
}

/**
 * Normalize user-supplied timeline filters. Orgs are Grafana org ids or names.
 * @param {any} raw
 * @param {string} [fallbackOrg]
 */
export function normalizeTimelineFilters(raw, fallbackOrg = "") {
  const src = raw && typeof raw === "object" ? raw : {};
  const orgs = [];
  for (const value of Array.isArray(src.orgs) ? src.orgs : []) {
    const org = String(value ?? "").trim();
    if (org && ORG_RE.test(org) && !orgs.includes(org)) orgs.push(org);
  }
  const fallback = String(fallbackOrg || "").trim();
  if (orgs.length === 0 && fallback && ORG_RE.test(fallback)) orgs.push(fallback);

  const kinds = pickCanonical(src.kinds, TIMELINE_KINDS);
  const rangeHours = TIMELINE_RANGE_HOURS.includes(Number(src.rangeHours))
    ? Number(src.rangeHours)
    : 6;
  const namespaces = [];
  for (const value of Array.isArray(src.namespaces) ? src.namespaces : []) {
    const ns = String(value ?? "").trim();
    if (ns && VALID_IDENTIFIER_RE.test(ns) && !namespaces.includes(ns)) namespaces.push(ns);
  }
  namespaces.sort((a, b) => a.localeCompare(b));
  return {
    orgs: orgs.slice(0, MAX_TIMELINE_ORGS),
    rangeHours,
    kinds: kinds.length > 0 ? kinds : [...DEFAULT_TIMELINE_KINDS],
    namespaces,
  };
}

/**
 * Stable cache key for normalized filters.
 * @param {ReturnType<typeof normalizeTimelineFilters>} filters
 */
export function timelineFilterKey(filters) {
  return JSON.stringify({
    orgs: [...filters.orgs].sort(),
    rangeHours: filters.rangeHours,
    kinds: filters.kinds,
    namespaces: filters.namespaces,
  });
}

/**
 * @param {string} metric
 * @param {string[]} matchers
 */
function sel(metric, matchers) {
  const list = matchers.filter(Boolean);
  if (metric.startsWith("{")) {
    return `{${[metric.slice(1, -1), ...list].join(", ")}}`;
  }
  return list.length > 0 ? `${metric}{${list.join(", ")}}` : metric;
}

/**
 * The PromQL instant queries for the selected kinds (same set for every org).
 * @param {ReturnType<typeof normalizeTimelineFilters>} filters
 * @returns {Array<{ key: string, kind: string, label: string, query: string }>}
 */
export function buildKubeTimelineQueries(filters) {
  const ns = filters.namespaces.length > 0 ? `namespace=~"${escapePromRegex(filters.namespaces)}"` : "";
  const range = `${filters.rangeHours}h`;
  const rangeSec = filters.rangeHours * 3600;
  const restarted = `(increase(${sel("kube_pod_container_status_restarts_total", [ns])}[${range}]) > 0.5)`;
  const lastSeen = (selector) =>
    `max_over_time(timestamp(${selector} == 1)[${range}:${SUBQUERY_STEP}])`;
  /** @type {Array<{ key: string, kind: string, label: string, query: string }>} */
  const out = [];
  for (const kind of filters.kinds) {
    if (kind === "restart") {
      out.push(
        {
          key: "restarts",
          kind,
          label: "Restart (count)",
          query: `sum by (namespace, pod, container) (increase(${sel("kube_pod_container_status_restarts_total", [ns])}[${range}])) > 0.5`,
        },
        {
          key: "lastReason",
          kind,
          label: "Restart (last reason)",
          query: `max by (namespace, pod, container, reason) (${sel("kube_pod_container_status_last_terminated_reason", [ns])} == 1) and on (namespace, pod, container) ${restarted}`,
        },
        {
          key: "lastExitCode",
          kind,
          label: "Restart (last exit code)",
          query: `max by (namespace, pod, container) (${sel("kube_pod_container_status_last_terminated_exitcode", [ns])}) and on (namespace, pod, container) ${restarted}`,
        },
        {
          key: "lastTime",
          kind,
          label: "Restart (last time)",
          query: `max by (namespace, pod, container) (${sel("kube_pod_container_status_last_terminated_timestamp_seconds", [ns])}) and on (namespace, pod, container) ${restarted}`,
        }
      );
    } else if (kind === "cannotStart") {
      out.push({
        key: "waiting",
        kind,
        label: "Cannot start",
        query: `max by (namespace, pod, container, reason) (${lastSeen(sel("kube_pod_container_status_waiting_reason", [ns, `reason=~"${WAITING_REASONS}"`]))})`,
      });
    } else if (kind === "evicted") {
      out.push({
        key: "evicted",
        kind,
        label: "Evicted",
        query: `max by (namespace, pod) (${lastSeen(sel("kube_pod_status_reason", [ns, 'reason="Evicted"']))})`,
      });
    } else if (kind === "failed") {
      out.push({
        key: "failed",
        kind,
        label: "Failed pods",
        query: `max by (namespace, pod) (${lastSeen(sel("kube_pod_status_phase", [ns, 'phase="Failed"']))})`,
      });
    } else if (kind === "unschedulable") {
      out.push({
        key: "unschedulable",
        kind,
        label: "Unschedulable",
        query: `max by (namespace, pod) (${lastSeen(sel("kube_pod_status_unschedulable", [ns]))})`,
      });
    } else if (kind === "deploy") {
      out.push({
        key: "deploy",
        kind,
        label: "Deploys",
        query: `max by (namespace, replicaset, owner_name) (${sel("kube_replicaset_created", [ns])} * on (namespace, replicaset) group_left (owner_name) max by (namespace, replicaset, owner_name) (${sel("kube_replicaset_owner", [ns, 'owner_kind="Deployment"'])})) > time() - ${rangeSec}`,
      });
    } else if (kind === "autoscaler") {
      out.push({
        key: "autoscaler",
        kind,
        label: "Autoscaler",
        query: `max by (namespace, horizontalpodautoscaler, hpa) (max_over_time(timestamp(changes(${sel(`{__name__=~"${HPA_METRICS}"}`, [ns])}[5m]) > 0)[${range}:${SUBQUERY_STEP}]))`,
      });
    }
  }
  return out;
}

/**
 * @param {any} resp
 * @returns {Array<{ metric: Record<string, string>, value: number }>}
 */
function vectorOf(resp) {
  const list = Array.isArray(resp?.data?.result) ? resp.data.result : [];
  const out = [];
  for (const item of list) {
    const metric = item?.metric && typeof item.metric === "object" ? item.metric : {};
    const num = Number(Array.isArray(item?.value) ? item.value[1] : NaN);
    if (Number.isFinite(num)) out.push({ metric, value: num });
  }
  return out;
}

/** @param {number} sec */
function isoFromSeconds(sec) {
  return Number.isFinite(sec) && sec > 1_000_000_000 ? new Date(Math.round(sec * 1000)).toISOString() : null;
}

/** @param {string} org */
function orgParam(org) {
  if (!org) return undefined;
  return /^\d+$/.test(org) ? Number(org) : org;
}

/**
 * @param {Map<string, number>} counts
 */
function summarizeCounts(counts) {
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, n]) => `${name} ${n}`)
    .join(", ");
}

/** @param {number} n @param {string} singular @param {string} plural */
function plural(n, singular, plural) {
  return `${n} ${n === 1 ? singular : plural}`;
}

/**
 * Build grouped rows for one org from the raw query results.
 * @param {string} org
 * @param {Record<string, any>} results
 * @param {ReturnType<typeof normalizeTimelineFilters>} filters
 */
function buildRowsForOrg(org, results, filters) {
  /** @type {Map<string, any>} */
  const rows = new Map();
  const rowFor = (kind, namespace, workload) => {
    const key = `${org}|${kind}|${namespace}|${workload}`;
    if (!rows.has(key)) {
      rows.set(key, {
        id: key,
        kind,
        label: TIMELINE_KIND_LABELS[kind] || kind,
        context: CONTEXT_TIMELINE_KINDS.has(kind),
        org,
        namespace,
        environment: OTHER_ENVIRONMENT,
        workload,
        time: null,
        count: 0,
        pods: [],
        reasonCounts: new Map(),
      });
    }
    return rows.get(key);
  };
  const bumpTime = (row, iso) => {
    if (iso && (!row.time || Date.parse(iso) > Date.parse(row.time))) row.time = iso;
  };

  if (results.restarts) {
    const podKey = (m) => `${m.namespace || ""}|${m.pod || ""}|${m.container || ""}`;
    const reasonBy = new Map(vectorOf(results.lastReason).map(({ metric }) => [podKey(metric), metric.reason || ""]));
    const exitBy = new Map(vectorOf(results.lastExitCode).map(({ metric, value }) => [podKey(metric), value]));
    const timeBy = new Map(vectorOf(results.lastTime).map(({ metric, value }) => [podKey(metric), isoFromSeconds(value)]));
    for (const { metric, value } of vectorOf(results.restarts)) {
      const count = Math.round(value);
      if (count < 1) continue;
      const key = podKey(metric);
      const row = rowFor("restart", metric.namespace || "", resolveKubeWorkload(metric));
      const reason = reasonBy.get(key) || "Unknown";
      const time = timeBy.get(key) || null;
      row.count += count;
      row.reasonCounts.set(reason, (row.reasonCounts.get(reason) || 0) + count);
      row.pods.push({
        pod: metric.pod || "",
        container: metric.container || "",
        count,
        reason,
        exitCode: exitBy.has(key) ? exitBy.get(key) : null,
        time,
      });
      bumpTime(row, time);
    }
  }

  for (const { metric, value } of vectorOf(results.waiting)) {
    const row = rowFor("cannotStart", metric.namespace || "", resolveKubeWorkload(metric));
    const reason = metric.reason || "Waiting";
    const time = isoFromSeconds(value);
    row.count += 1;
    row.reasonCounts.set(reason, (row.reasonCounts.get(reason) || 0) + 1);
    row.pods.push({ pod: metric.pod || "", container: metric.container || "", count: 1, reason, exitCode: null, time });
    bumpTime(row, time);
  }

  for (const [key, kind] of [
    ["evicted", "evicted"],
    ["failed", "failed"],
    ["unschedulable", "unschedulable"],
  ]) {
    for (const { metric, value } of vectorOf(results[key])) {
      const pod = metric.pod || "";
      const row = rowFor(kind, metric.namespace || "", workloadFromPod(pod) || "unknown");
      const time = isoFromSeconds(value);
      row.count += 1;
      row.pods.push({ pod, container: "", count: 1, reason: "", exitCode: null, time });
      bumpTime(row, time);
    }
  }

  for (const { metric, value } of vectorOf(results.deploy)) {
    const row = rowFor("deploy", metric.namespace || "", metric.owner_name || "unknown");
    const time = isoFromSeconds(value);
    row.count += 1;
    row.pods.push({ pod: metric.replicaset || "", container: "", count: 1, reason: "new ReplicaSet", exitCode: null, time });
    bumpTime(row, time);
  }

  for (const { metric, value } of vectorOf(results.autoscaler)) {
    const name = metric.horizontalpodautoscaler || metric.hpa || "unknown";
    const row = rowFor("autoscaler", metric.namespace || "", name);
    row.count += 1;
    bumpTime(row, isoFromSeconds(value));
  }

  const out = [];
  for (const row of rows.values()) {
    row.pods.sort((a, b) => (Date.parse(b.time || "") || 0) - (Date.parse(a.time || "") || 0) || a.pod.localeCompare(b.pod));
    const podCount = row.pods.length;
    const podsText = plural(podCount, "pod", "pods");
    let details;
    if (row.kind === "restart") {
      details = `${row.count} restart(s) in the last ${filters.rangeHours}h across ${podsText} · last reason ${summarizeCounts(row.reasonCounts)}`;
    } else if (row.kind === "cannotStart") {
      details = `${Array.from(row.reasonCounts.keys()).sort().join(", ")} on ${podsText}`;
    } else if (row.kind === "evicted") {
      details = `${podsText} evicted`;
    } else if (row.kind === "failed") {
      details = `${podsText} in Failed phase`;
    } else if (row.kind === "unschedulable") {
      details = `${podsText} could not be scheduled`;
    } else if (row.kind === "deploy") {
      details = `${plural(row.count, "rollout", "rollouts")} (new ReplicaSet ${row.pods[0]?.pod || "-"})`;
    } else {
      details = "Desired replicas changed";
    }
    const { reasonCounts, ...rest } = row;
    out.push({
      ...rest,
      podCount,
      pods: row.pods.slice(0, MAX_ROW_PODS),
      reasons: Array.from(reasonCounts.entries()).map(([reason, count]) => ({ reason, count })),
      details,
      exploreUrl: null,
      logsUrl: null,
    });
  }
  return out;
}

/**
 * Narrow PromQL for one row, used for its "Grafana" link.
 * @param {any} row
 * @param {number} rangeHours
 */
function rowPromQuery(row, rangeHours) {
  const ns = `namespace="${row.namespace}"`;
  const pods = row.pods.map((p) => p.pod).filter(Boolean).slice(0, MAX_LINK_PODS);
  const podMatch = pods.length > 0 ? `pod=~"${escapePromRegex(pods)}"` : "";
  switch (row.kind) {
    case "restart":
      return `increase(${sel("kube_pod_container_status_restarts_total", [ns, podMatch])}[${rangeHours}h])`;
    case "cannotStart":
      return `${sel("kube_pod_container_status_waiting_reason", [ns, podMatch])} == 1`;
    case "evicted":
      return `${sel("kube_pod_status_reason", [ns, podMatch, 'reason="Evicted"'])}`;
    case "failed":
      return `${sel("kube_pod_status_phase", [ns, podMatch, 'phase="Failed"'])}`;
    case "unschedulable":
      return `${sel("kube_pod_status_unschedulable", [ns, podMatch])}`;
    case "deploy":
      return `${sel("kube_replicaset_owner", [ns, `owner_name="${row.workload}"`])}`;
    default:
      return `${sel(`{__name__=~"${HPA_METRICS}"}`, [ns])}`;
  }
}

/**
 * Loki selector for one row's "Logs" link (pod labels as set by the usual Kubernetes log shippers).
 * @param {any} row
 */
function rowLokiSelector(row) {
  const pods = row.pods.map((p) => p.pod).filter(Boolean).slice(0, MAX_LINK_PODS);
  const podRe =
    row.kind === "deploy" || row.kind === "autoscaler" || pods.length === 0
      ? `${escapePromRegex([row.workload])}-.*`
      : escapePromRegex(pods);
  return `{namespace="${row.namespace}", pod=~"${podRe}"}`;
}

/**
 * Tag each row with its environment from the current rules ("other" when none match). The
 * environment filter is applied in the browser, so changing rules or the filter needs no new
 * Grafana queries; saved snapshots are re-tagged when served.
 * @param {any[]} rows
 * @param {unknown} environments
 */
export function applyEnvironments(rows, environments) {
  const classify = createEnvironmentClassifier(environments);
  for (const row of rows) row.environment = classify(row.namespace) || OTHER_ENVIRONMENT;
  return rows;
}

/**
 * Run the timeline queries for every selected org and group them into rows, newest first.
 * @param {any} grafanaClient
 * @param {ReturnType<typeof normalizeTimelineFilters>} filters
 * @param {{ nowMs: number, concurrency?: number, environments?: unknown }} opts
 */
export async function collectKubeTimeline(grafanaClient, filters, opts) {
  const nowMs = opts.nowMs;
  const queries = buildKubeTimelineQueries(filters);
  const orgs = filters.orgs.length > 0 ? filters.orgs : [""];
  /** @type {string[]} */
  const errors = [];
  /** Thanos partial-response warnings: rows may be missing even though every query answered. */
  /** @type {string[]} */
  const warnings = [];

  const jobs = [];
  for (const org of orgs) {
    for (const q of queries) jobs.push({ org, q });
  }
  const settled = await runWithConcurrency(
    jobs.map(({ org, q }) => () => grafanaClient.queryPrometheus({ org: orgParam(org), query: q.query })),
    opts.concurrency || 3
  );

  /** @type {Map<string, Record<string, any>>} */
  const byOrg = new Map(orgs.map((org) => [org, {}]));
  jobs.forEach(({ org, q }, i) => {
    const res = settled[i];
    if (res.status === "fulfilled") {
      byOrg.get(org)[q.key] = res.value;
      for (const w of promWarnings(res.value)) if (!warnings.includes(w)) warnings.push(w);
    } else {
      const reason = res.reason instanceof Error ? res.reason.message : String(res.reason);
      errors.push(`${q.label}${org ? ` [org ${org}]` : ""}: ${reason}`);
    }
  });

  /** @type {any[]} */
  const rows = [];
  for (const org of orgs) rows.push(...buildRowsForOrg(org, byOrg.get(org) || {}, filters));
  applyEnvironments(rows, opts.environments);

  const kindOrder = new Map(TIMELINE_KINDS.map((k, i) => [k, i]));
  rows.sort(
    (a, b) =>
      (Date.parse(b.time || "") || 0) - (Date.parse(a.time || "") || 0) ||
      (kindOrder.get(a.kind) ?? 99) - (kindOrder.get(b.kind) ?? 99) ||
      a.namespace.localeCompare(b.namespace) ||
      a.workload.localeCompare(b.workload)
  );

  if (typeof grafanaClient.buildExploreLink === "function") {
    await runWithConcurrency(
      rows.map((row) => async () => {
        const org = orgParam(row.org);
        const timeMs = Date.parse(row.time || "");
        const [prom, logs] = await Promise.allSettled([
          grafanaClient.buildExploreLink({
            datasourceType: "prometheus",
            preferredName: "Thanos",
            query: rowPromQuery(row, filters.rangeHours),
            rangeFrom: `now-${filters.rangeHours}h`,
            rangeTo: "now",
            org,
          }),
          grafanaClient.buildExploreLink({
            datasourceType: "loki",
            query: rowLokiSelector(row),
            rangeFrom: Number.isFinite(timeMs) ? String(timeMs - 15 * 60_000) : `now-${filters.rangeHours}h`,
            rangeTo: Number.isFinite(timeMs) ? String(Math.min(nowMs, timeMs + 15 * 60_000)) : "now",
            org,
          }),
        ]);
        row.exploreUrl = prom.status === "fulfilled" ? prom.value || null : null;
        row.logsUrl = logs.status === "fulfilled" ? logs.value || null : null;
      }),
      4
    );
  }

  /** @type {Record<string, number>} */
  const counts = Object.fromEntries(filters.kinds.map((k) => [k, 0]));
  for (const row of rows) counts[row.kind] = (counts[row.kind] || 0) + row.count;
  const eventCount = rows.filter((r) => !r.context).reduce((acc, r) => acc + r.count, 0);

  return {
    rows,
    counts,
    eventCount,
    errors,
    warnings,
    queries: queries.map(({ kind, label, query }) => ({ kind, label, query })),
    queryCount: jobs.length,
    range: {
      hours: filters.rangeHours,
      fromIso: new Date(nowMs - filters.rangeHours * 3600_000).toISOString(),
      toIso: new Date(nowMs).toISOString(),
    },
  };
}
