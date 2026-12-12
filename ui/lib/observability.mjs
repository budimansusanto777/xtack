// @ts-check
import { createEnvironmentClassifier, normalizeEnvironmentRules } from "./environments.mjs";
import {
  buildHttpQueries,
  httpJoinMatcher,
  normalizeHttpMetrics,
  statusClass,
} from "../js/http-metrics.js";

export const VALID_WATCH_KINDS = new Set(["k8s", "pubsub", "sql", "redis"]);
export const VALID_IDENTIFIER_RE = /^[a-zA-Z0-9._-]+$/;
export const DEFAULT_COOLDOWN_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_SIGNAL_AGE_MS = 2 * 24 * 60 * 60 * 1000;
// A breached sweep only advances a rule's persistence when it runs at least this long after the
// last counted sweep, so back-to-back manual sweeps cannot satisfy `requiredSweeps` in seconds.
// Just under the 60s minimum sweep interval to tolerate browser timer jitter.
export const MIN_SWEEP_GAP_MS = 50_000;
export const MAX_EVENT_POD_NAMES = 20;
export const MAX_SERVICE_HEALTH_TARGETS = 100;
export const SERVICE_HEALTH_BATCH_SIZE = 25;
export const VALID_SERVICE_WINDOWS = new Set(["5m", "15m", "1h"]);
/** A rule firing this long without a break is chronic: known, not news. */
export const CHRONIC_FIRING_MS = 24 * 60 * 60 * 1000;
/** A rule that started firing this many times within FLAP_WINDOW_MS is flapping. */
export const FLAP_MIN_STARTS = 3;
export const FLAP_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Deploys are read this far back, and count as related when created up to this long before a rule fired. */
export const DEPLOY_LOOKBACK_HOURS = 6;
export const DEPLOY_BEFORE_FIRING_MS = 2 * 60 * 60 * 1000;
/** Slack after the firing start, since a Kubernetes rule's start comes from the event time. */
const DEPLOY_AFTER_FIRING_MS = 15 * 60 * 1000;
export const INFRA_SIDECAR_CONTAINERS = new Set([
  "pod",
  "envoy",
  "istio-proxy",
  "cloud-sql-proxy",
  "cloudsql-proxy",
  "kube-metrics-wrapper",
  "otel-collector",
  "fluentbit",
  "fluent-bit",
  "prometheus-to-sd",
]);

/**
 * Best-effort owner name from a generated pod name: strips the Deployment/CronJob
 * `-<hash>-<suffix>`, StatefulSet `-<ordinal>`, or DaemonSet/Job `-<suffix>` tail.
 * @param {string} pod
 */
export function workloadFromPod(pod) {
  const name = String(pod || "").trim();
  const replicaSetPod = name.match(/^(.+)-[a-z0-9]{6,10}-[a-z0-9]{5}$/);
  if (replicaSetPod) return replicaSetPod[1];
  const statefulSetPod = name.match(/^(.+)-\d+$/);
  if (statefulSetPod) return statefulSetPod[1];
  const suffixedPod = name.match(/^(.+)-[a-z0-9]{5}$/);
  if (suffixedPod) return suffixedPod[1];
  return name;
}

/**
 * Workload key for a kube-state-metrics series. App containers use their container name;
 * shared sidecars (istio-proxy, cloud-sql-proxy, ...) are scoped to their pod's owner so
 * restarts of the same sidecar in different deployments stay separate.
 * @param {Record<string, string>} metric
 */
export function resolveKubeWorkload(metric) {
  const container = String(metric?.container || "").trim();
  const owner = workloadFromPod(metric?.pod || "");
  if (container && INFRA_SIDECAR_CONTAINERS.has(container.toLowerCase())) {
    return owner ? `${owner}/${container}` : container;
  }
  return container || owner || "unknown";
}

/**
 * Memory-trend (24h OOM projection) breach: already >= 60% of limit and the 6h
 * predict_linear projection reaches the limit within 24h.
 * @param {any} sh Service Health row
 */
export function isMemTrendBreached(sh) {
  return (
    typeof sh?.memPct === "number" &&
    sh.memPct >= 60 &&
    typeof sh.memProjected24hPct === "number" &&
    sh.memProjected24hPct >= 100 &&
    typeof sh.memHoursToLimit === "number" &&
    sh.memHoursToLimit > 0
  );
}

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
  const winRaw = String(src.serviceHealthWindow || "5m").trim();
  const serviceHealthWindow = VALID_SERVICE_WINDOWS.has(winRaw) ? winRaw : "5m";
  return {
    org: String(src.org || fallbackOrg || "").trim(),
    namespaces: normalizeIdentifierList(src.namespaces),
    gcpProjects: normalizeIdentifierList(src.gcpProjects),
    serviceHealthServices: normalizeIdentifierList(src.serviceHealthServices).slice(
      0,
      MAX_SERVICE_HEALTH_TARGETS
    ),
    serviceHealthWindow,
    serviceHealthAutoSweep: src.serviceHealthAutoSweep === true,
    watchlistOnly: src.watchlistOnly === true,
    intervalSec,
    adaptiveOnFiring: src.adaptiveOnFiring === true,
    autoTriggerAi: src.autoTriggerAi === true,
    environments: normalizeEnvironmentRules(src.environments),
    httpMetrics: normalizeHttpMetrics(src.httpMetrics),
  };
}

/**
 * Resolve explicit Service Health target names, falling back to watched k8s services.
 * @param {any} scope
 * @param {any[]} watchlist
 * @returns {string[]}
 */
export function resolveServiceHealthTargets(scope, watchlist = []) {
  const explicit = normalizeIdentifierList(scope?.serviceHealthServices);
  if (explicit.length > 0) return explicit.slice(0, MAX_SERVICE_HEALTH_TARGETS);
  const k8sWatched = (Array.isArray(watchlist) ? watchlist : [])
    .filter((w) => w?.kind === "k8s" && w?.name)
    .map((w) => w.name);
  return normalizeIdentifierList(k8sWatched).slice(0, MAX_SERVICE_HEALTH_TARGETS);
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

const MAX_GAP_DETAIL_CHARS = 300;

/**
 * A query that returned nothing usable this sweep ("failed") or only part of the data
 * ("partial", e.g. a Thanos partial response because a store was down).
 * @typedef {{ source: string, status: "failed" | "partial", detail: string }} DataGap
 */

/**
 * Warnings on a Prometheus API response. Thanos sets them on partial responses, when some
 * stores did not answer and series may be missing.
 * @param {any} resp
 * @returns {string[]}
 */
export function promWarnings(resp) {
  const raw = Array.isArray(resp?.warnings) ? resp.warnings : [];
  const out = [];
  for (const w of raw) {
    const text = String(w ?? "").trim().slice(0, MAX_GAP_DETAIL_CHARS);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

/** @param {unknown} reason */
function reasonText(reason) {
  const msg = reason instanceof Error ? reason.message : String(/** @type {any} */ (reason)?.message || reason);
  return msg.slice(0, MAX_GAP_DETAIL_CHARS);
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
  /** @type {DataGap[]} */
  const gaps = [];
  /** Scoped namespaces with no kube_pod_info series: nothing there can raise a Kubernetes rule. */
  /** @type {string[]} */
  const noDataNamespaces = [];

  if (!grafanaClient) {
    return { kubeEvents, redis, grafanaAlerts, errors, gaps, noDataNamespaces };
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
          // HPAs at maxReplicas whose metrics want more pods: the controller sets ScalingLimited=true
          // (reason TooManyReplicas). HPAs pinned with minReplicas == maxReplicas are skipped, since
          // ScalingLimited there usually means TooFewReplicas. kube-state-metrics v2 label names.
          key: "hpaMaxed",
          fn: () =>
            grafanaClient.queryPrometheus({
              org,
              query: `(max by (namespace, horizontalpodautoscaler) (kube_horizontalpodautoscaler_status_current_replicas{namespace=~"${nsRe}"}) >= on (namespace, horizontalpodautoscaler) max by (namespace, horizontalpodautoscaler) (kube_horizontalpodautoscaler_spec_max_replicas{namespace=~"${nsRe}"})) and on (namespace, horizontalpodautoscaler) (max by (namespace, horizontalpodautoscaler) (kube_horizontalpodautoscaler_status_condition{namespace=~"${nsRe}", condition="ScalingLimited", status="true"}) == 1) unless on (namespace, horizontalpodautoscaler) (max by (namespace, horizontalpodautoscaler) (kube_horizontalpodautoscaler_spec_min_replicas{namespace=~"${nsRe}"}) >= on (namespace, horizontalpodautoscaler) max by (namespace, horizontalpodautoscaler) (kube_horizontalpodautoscaler_spec_max_replicas{namespace=~"${nsRe}"}))`,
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
              // maxmemory=0 means "no limit": drop those series instead of dividing by a clamped 1 byte.
              query: `max by (namespace, instance) (redis_memory_used_bytes{namespace=~"${nsRe}"} / (redis_memory_max_bytes{namespace=~"${nsRe}"} > 0) * 100)`,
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
        {
          key: "podCount",
          fn: () =>
            grafanaClient.queryPrometheus({
              org,
              query: `count by (namespace) (kube_pod_info{namespace=~"${nsRe}"})`,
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
      const warnings = promWarnings(res.value);
      if (warnings.length > 0) {
        gaps.push({ source: promJobs[i].key, status: "partial", detail: warnings.join(" | ") });
      }
    } else {
      errors.push(
        `Grafana PromQL (${promJobs[i].key}): ${res.reason?.message || String(res.reason)}`
      );
      gaps.push({ source: promJobs[i].key, status: "failed", detail: reasonText(res.reason) });
    }
  }
  // Only a complete pod count can prove a namespace is empty (or misspelled in the scope).
  if (promResults.podCount && promWarnings(promResults.podCount).length === 0) {
    const seen = new Set(extractPromVector(promResults.podCount).map((s) => s.metric.namespace));
    for (const ns of namespaces) if (!seen.has(ns)) noDataNamespaces.push(ns);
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
    gaps.push({ source: "alerts", status: "failed", detail: reasonText(alertsRes.reason) });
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

  // One event per (kind, namespace, workload): pods of the same workload are folded together so
  // each event maps to exactly one rule id and the worst pod decides the rule.
  /** @type {Map<string, any>} */
  const kubeByKey = new Map();
  /**
   * @param {string} kind
   * @param {Record<string, string>} metric
   * @param {{ workload?: string, restarts?: number, replicas?: number, eventTime?: string | null, exploreUrl?: string }} [extra]
   */
  const addKubeEvent = (kind, metric, extra = {}) => {
    const namespace = metric.namespace || "";
    const workload = extra.workload || resolveKubeWorkload(metric);
    const key = `${kind}:${namespace}:${workload}`;
    let ev = kubeByKey.get(key);
    if (!ev) {
      ev = {
        kind,
        namespace,
        workload,
        podSet: new Set(),
        restarts: 0,
        maxPodRestarts: 0,
        replicas: 0,
        eventTime: null,
        exploreUrl: extra.exploreUrl || "",
      };
      kubeByKey.set(key, ev);
    }
    ev.replicas = Math.max(ev.replicas, Number(extra.replicas || 0));
    if (metric.pod) ev.podSet.add(metric.pod);
    const restarts = Number(extra.restarts || 0);
    ev.restarts = Math.round((ev.restarts + restarts) * 10) / 10;
    ev.maxPodRestarts = Math.max(ev.maxPodRestarts, restarts);
    const eventTime = extra.eventTime || null;
    if (eventTime && (!ev.eventTime || Date.parse(eventTime) > Date.parse(ev.eventTime))) {
      ev.eventTime = eventTime;
    }
  };

  if (promResults.replicaFailure) {
    const exploreUrl = promResults.replicaFailure.exploreUrl || "";
    for (const { metric } of extractPromVector(promResults.replicaFailure)) {
      addKubeEvent("ReplicaFailure", metric, {
        workload: metric.deployment || "unknown",
        exploreUrl,
      });
    }
  }

  if (promResults.hpaMaxed) {
    const exploreUrl = promResults.hpaMaxed.exploreUrl || "";
    for (const { metric, value } of extractPromVector(promResults.hpaMaxed)) {
      addKubeEvent("HPAMaxed", metric, {
        workload: metric.horizontalpodautoscaler || "unknown",
        replicas: Math.round(value),
        exploreUrl,
      });
    }
  }

  if (promResults.waiting) {
    const exploreUrl = promResults.waiting.exploreUrl || "";
    for (const { metric } of extractPromVector(promResults.waiting)) {
      addKubeEvent(metric.reason || "Waiting", metric, {
        eventTime: lookupTermIso(metric),
        exploreUrl,
      });
    }
  }

  if (promResults.oom) {
    const exploreUrl = promResults.oom.exploreUrl || "";
    for (const { metric } of extractPromVector(promResults.oom)) {
      addKubeEvent("OOMKilled", metric, { eventTime: lookupTermIso(metric), exploreUrl });
    }
  }

  if (promResults.restarts) {
    const exploreUrl = promResults.restarts.exploreUrl || "";
    for (const { metric, value } of extractPromVector(promResults.restarts)) {
      addKubeEvent("Restart", metric, {
        restarts: Math.round(value * 10) / 10,
        eventTime: lookupTermIso(metric),
        exploreUrl,
      });
    }
  }

  for (const ev of kubeByKey.values()) {
    const pods = Array.from(ev.podSet).sort((a, b) => a.localeCompare(b));
    const podCount = pods.length;
    const podLabel =
      ev.kind === "ReplicaFailure" || ev.kind === "HPAMaxed"
        ? ev.workload
        : podCount === 1
        ? pods[0]
        : podCount > 1
        ? `${podCount} pods`
        : ev.workload;
    let details;
    if (ev.kind === "ReplicaFailure") {
      details = `Deployment ${ev.workload} ReplicaFailure=true`;
    } else if (ev.kind === "HPAMaxed") {
      details = `HPA ${ev.workload} is at maxReplicas (${ev.replicas} replicas) and still wants more (ScalingLimited)`;
    } else if (ev.kind === "Restart") {
      details =
        podCount > 1
          ? `${ev.restarts} restart(s) in 6h across ${podCount} pods (max ${ev.maxPodRestarts} on one pod)`
          : `${ev.restarts} restart(s) in 6h (${podLabel})`;
    } else if (ev.kind === "OOMKilled") {
      details = `${podLabel} last terminated: OOMKilled`;
    } else {
      details = `${podLabel} waiting: ${ev.kind}`;
    }
    kubeEvents.push({
      kind: ev.kind,
      namespace: ev.namespace,
      workload: ev.workload,
      pod: podLabel,
      pods: pods.slice(0, MAX_EVENT_POD_NAMES),
      podCount,
      restarts: ev.restarts,
      maxPodRestarts: ev.maxPodRestarts,
      value: ev.kind === "Restart" ? ev.restarts : ev.kind === "HPAMaxed" ? ev.replicas : 1,
      eventTime: ev.eventTime,
      details,
      exploreUrl: ev.exploreUrl,
    });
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

  return { kubeEvents, redis, grafanaAlerts, errors, gaps, noDataNamespaces };
}

/**
 * New Deployment ReplicaSets (deploys and rollbacks) in the namespaces, newest within the lookback.
 * One query; callers only ask for namespaces with active rules.
 * @param {any} grafanaClient
 * @param {{ org?: string, namespaces?: string[], lookbackHours?: number }} opts
 * @returns {Promise<{ deploys: Array<{ namespace: string, deployment: string, replicaset: string, createdAt: string }>, error: string }>}
 */
export async function collectRecentDeploys(grafanaClient, opts = {}) {
  const namespaces = normalizeIdentifierList(opts.namespaces).filter((ns) => ns !== "-");
  if (!grafanaClient || namespaces.length === 0) return { deploys: [], error: "" };
  const hours = Number(opts.lookbackHours) > 0 ? Number(opts.lookbackHours) : DEPLOY_LOOKBACK_HOURS;
  const nsRe = escapePromRegex(namespaces);
  const query = `max by (namespace, replicaset, owner_name) (kube_replicaset_created{namespace=~"${nsRe}"} * on (namespace, replicaset) group_left (owner_name) max by (namespace, replicaset, owner_name) (kube_replicaset_owner{namespace=~"${nsRe}", owner_kind="Deployment"})) > time() - ${Math.round(hours * 3600)}`;
  try {
    const resp = await grafanaClient.queryPrometheus({ org: opts.org ? String(opts.org).trim() : undefined, query });
    const deploys = extractPromVector(resp)
      .filter(({ metric, value }) => metric.owner_name && value > 1_000_000_000)
      .map(({ metric, value }) => ({
        namespace: metric.namespace || "",
        deployment: metric.owner_name,
        replicaset: metric.replicaset || "",
        createdAt: new Date(Math.round(value) * 1000).toISOString(),
      }));
    return { deploys, error: "" };
  } catch (err) {
    return { deploys: [], error: reasonText(err) };
  }
}

/**
 * Tie each active Kubernetes-scoped rule (firing, investigating, or warming) to the newest deploy
 * of its workload created from 2h before it fired (or now, while warming) to shortly after.
 * A Deployment matches a rule's service by name or as "<service>-...". Other rules lose any old annotation.
 * @param {any[]} rules
 * @param {Array<{ namespace: string, deployment: string, replicaset: string, createdAt: string }>} deploys
 * @param {number} nowMs
 */
export function annotateRecentDeploys(rules, deploys, nowMs) {
  for (const rule of rules) {
    delete rule.recentDeploy;
    const active =
      rule.state === "FIRING" || rule.state === "INVESTIGATING" || Number(rule.consecutiveSweeps || 0) > 0;
    if (!active || rule.scopeKind !== "ns") continue;
    const firingMs = Date.parse(rule.firingSince || "");
    const startMs = Number.isFinite(firingMs) ? firingMs : nowMs;
    const fromMs = startMs - DEPLOY_BEFORE_FIRING_MS;
    const toMs = Math.min(nowMs, startMs + DEPLOY_AFTER_FIRING_MS);
    const service = String(rule.service || "");
    let best = null;
    for (const d of deploys) {
      if (d.namespace !== rule.scope) continue;
      if (d.deployment !== service && !d.deployment.startsWith(`${service}-`)) continue;
      const t = Date.parse(d.createdAt);
      if (!(t >= fromMs && t <= toMs)) continue;
      if (!best || t > Date.parse(best.createdAt)) best = d;
    }
    if (best) {
      rule.recentDeploy = { deployment: best.deployment, replicaset: best.replicaset, createdAt: best.createdAt };
    }
  }
}

/**
 * Execute async thunks with bounded concurrency while preserving result order.
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {number} limit
 * @returns {Promise<Array<PromiseSettledResult<T>>>}
 */
export async function runWithConcurrency(tasks, limit = 3) {
  const cap = Math.max(1, Math.trunc(limit));
  /** @type {Array<PromiseSettledResult<T>>} */
  const results = new Array(tasks.length);
  let cursor = 0;

  async function worker() {
    while (cursor < tasks.length) {
      const idx = cursor;
      cursor += 1;
      try {
        results[idx] = { status: "fulfilled", value: await tasks[idx]() };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(cap, tasks.length) }, () => worker())
  );
  return results;
}

/**
 * Fetch per-service Golden Signals (Restarts, RPS, 5xx, 4xx, CPU %, Memory %, Throttle %,
 * p95/p99 latency) strictly for explicitly selected services (never scanning whole clusters).
 * @param {any} grafanaClient
 * HTTP signals come from the scope's HTTP metric mapping (ui/js/http-metrics.js). Its series are
 * tied to namespace rows by an environment label (matched against the environment rules), by a
 * namespace label, or, with no join label, to the service's only namespace row.
 * @param {{ org?: string, services?: string[], namespaces?: string[], window?: string, concurrency?: number, batchSize?: number, environments?: unknown, httpMetrics?: unknown }} opts
 */
export async function collectServiceHealthSignals(grafanaClient, opts = {}) {
  const org = opts.org ? String(opts.org).trim() : undefined;
  const classifyEnv = createEnvironmentClassifier(opts.environments);
  const services = normalizeIdentifierList(opts.services).slice(
    0,
    MAX_SERVICE_HEALTH_TARGETS
  );
  const namespaces = normalizeIdentifierList(opts.namespaces);
  const rawWin = String(opts.window || "5m").trim();
  const win = VALID_SERVICE_WINDOWS.has(rawWin) ? rawWin : "5m";
  const concurrency =
    Number.isFinite(Number(opts.concurrency)) && Number(opts.concurrency) > 0
      ? Math.trunc(Number(opts.concurrency))
      : 3;
  const batchSize =
    Number.isFinite(Number(opts.batchSize)) && Number(opts.batchSize) > 0
      ? Math.trunc(Number(opts.batchSize))
      : SERVICE_HEALTH_BATCH_SIZE;
  const errors = [];
  /** @type {any[]} */
  const rows = [];

  /** @type {Map<string, DataGap>} */
  const gapByKey = new Map();
  /** Query keys that failed or came back partial, per service (queries run in batches of services). */
  /** @type {Map<string, { failed: Set<string>, partial: Set<string> }>} */
  const gapsBySvc = new Map();

  if (!grafanaClient || services.length === 0) {
    return { services: rows, errors, gaps: [] };
  }

  const nsRe = escapePromRegex(namespaces);
  const nsClause = nsRe ? `, namespace=~"${nsRe}"` : "";
  const http = normalizeHttpMetrics(opts.httpMetrics);
  // Narrow the HTTP queries to the scoped namespaces (or their environments), unless a scoped
  // namespace matches no environment rule (its traffic would otherwise be filtered out).
  const scopedEnvs = namespaces.map((ns) => classifyEnv(ns));
  const joinMatcher = httpJoinMatcher(http, {
    environments: scopedEnvs.includes("") ? [] : Array.from(new Set(scopedEnvs)),
    namespaces,
  });
  const wantedSet = new Set(services);

  /** @type {Array<{ key: string, query: string, chunk: string[] }>} */
  const jobs = [];
  for (let i = 0; i < services.length; i += batchSize) {
    const chunk = services.slice(i, i + batchSize);
    const svcRe = escapePromRegex(chunk);
    /** @type {Array<{ key: string, query: string }>} */
    const batch = [];
    batch.push(
      ...buildHttpQueries(http, { serviceMatcher: `=~"${svcRe}"`, joinMatcher, window: win }),
      {
        key: "restarts6h",
        query: `sum by (namespace, container) (increase(kube_pod_container_status_restarts_total{container=~"${svcRe}"${nsClause}}[6h]))`,
      },
      {
        key: "cpuUse",
        query: `max by (namespace, container) (rate(container_cpu_usage_seconds_total{container=~"${svcRe}"${nsClause}}[${win}]))`,
      },
      {
        key: "cpuLimit",
        query: `max by (namespace, container) (kube_pod_container_resource_limits{container=~"${svcRe}", resource="cpu"${nsClause}})`,
      },
      {
        key: "memUse",
        query: `max by (namespace, container) (container_memory_working_set_bytes{container=~"${svcRe}"${nsClause}})`,
      },
      {
        key: "memLimit",
        query: `max by (namespace, container) (kube_pod_container_resource_limits{container=~"${svcRe}", resource="memory"${nsClause}})`,
      },
      {
        key: "memProj24h",
        query: `max by (namespace, container) (predict_linear(container_memory_working_set_bytes{container=~"${svcRe}"${nsClause}}[6h], 86400))`,
      },
      {
        key: "throttle",
        query: `max by (namespace, container) (rate(container_cpu_cfs_throttled_periods_total{container=~"${svcRe}"${nsClause}}[${win}]) / clamp_min(rate(container_cpu_cfs_periods_total{container=~"${svcRe}"${nsClause}}[${win}]), 1) * 100)`,
      }
    );
    jobs.push(...batch.map((j) => ({ ...j, chunk })));
  }

  const settled = await runWithConcurrency(
    jobs.map((j) => () => grafanaClient.queryPrometheus({ org, query: j.query })),
    concurrency
  );

  /**
   * @param {{ key: string, chunk: string[] }} job
   * @param {"failed" | "partial"} status
   * @param {string} detail
   */
  const noteGap = (job, status, detail) => {
    for (const svc of job.chunk) {
      if (!gapsBySvc.has(svc)) gapsBySvc.set(svc, { failed: new Set(), partial: new Set() });
      gapsBySvc.get(svc)[status].add(job.key);
    }
    if (!gapByKey.has(`${job.key}:${status}`)) gapByKey.set(`${job.key}:${status}`, { source: job.key, status, detail });
  };

  /** @type {Record<string, { data: { result: any[] } }>} */
  const resByKey = {};
  for (let i = 0; i < jobs.length; i += 1) {
    const r = settled[i];
    const key = jobs[i].key;
    if (r.status === "fulfilled") {
      const vec = Array.isArray(r.value?.data?.result) ? r.value.data.result : [];
      if (!resByKey[key]) resByKey[key] = { data: { result: [] } };
      resByKey[key].data.result.push(...vec);
      const warnings = promWarnings(r.value);
      if (warnings.length > 0) noteGap(jobs[i], "partial", warnings.join(" | "));
    } else {
      errors.push(
        `Service Health (${key}): ${r.reason?.message || String(r.reason)}`
      );
      noteGap(jobs[i], "failed", reasonText(r.reason));
    }
  }

  /** @type {Map<string, any>} */
  const svcMap = new Map();
  // Rows without a namespace ("-") hold Envoy traffic that matched no namespace row; they are
  // kept apart per environment.
  const getRow = (namespace, service, envName = "") => {
    const ns = String(namespace || "-").trim() || "-";
    const key = ns === "-" ? `-:${envName}:${service}` : `${ns}:${service}`;
    if (!svcMap.has(key)) {
      svcMap.set(key, {
        service,
        namespace: ns,
        environment: ns === "-" ? envName : classifyEnv(ns),
        hasHttpMetrics: false,
        restarts6h: 0,
        rps: 0,
        err5xxRps: 0,
        err4xxRps: 0,
        err5xxPct: 0,
        err4xxPct: 0,
        cpuCores: null,
        cpuLimitCores: null,
        cpuPct: null,
        memBytes: null,
        memLimitBytes: null,
        memPct: null,
        memProjected24hBytes: null,
        memProjected24hPct: null,
        memGrowthMbPerHour: null,
        memHoursToLimit: null,
        throttlePct: null,
        p95Ms: null,
        p99Ms: null,
      });
    }
    return svcMap.get(key);
  };

  for (const { metric, value } of extractPromVector(resByKey.restarts6h)) {
    const svc = metric.container || "";
    if (!wantedSet.has(svc)) continue;
    getRow(metric.namespace, svc).restarts6h = Math.round(value * 10) / 10;
  }
  for (const { metric, value } of extractPromVector(resByKey.cpuUse)) {
    const svc = metric.container || "";
    if (!wantedSet.has(svc)) continue;
    getRow(metric.namespace, svc).cpuCores = Math.round(value * 1000) / 1000;
  }
  for (const { metric, value } of extractPromVector(resByKey.cpuLimit)) {
    const svc = metric.container || "";
    if (!wantedSet.has(svc) || value <= 0) continue;
    getRow(metric.namespace, svc).cpuLimitCores = Math.round(value * 1000) / 1000;
  }
  for (const { metric, value } of extractPromVector(resByKey.memUse)) {
    const svc = metric.container || "";
    if (!wantedSet.has(svc)) continue;
    getRow(metric.namespace, svc).memBytes = Math.round(value);
  }
  for (const { metric, value } of extractPromVector(resByKey.memLimit)) {
    const svc = metric.container || "";
    if (!wantedSet.has(svc) || value <= 0) continue;
    getRow(metric.namespace, svc).memLimitBytes = Math.round(value);
  }
  for (const { metric, value } of extractPromVector(resByKey.memProj24h)) {
    const svc = metric.container || "";
    if (!wantedSet.has(svc) || !Number.isFinite(value)) continue;
    getRow(metric.namespace, svc).memProjected24hBytes = Math.max(0, Math.round(value));
  }
  for (const { metric, value } of extractPromVector(resByKey.throttle)) {
    const svc = metric.container || "";
    if (!wantedSet.has(svc)) continue;
    getRow(metric.namespace, svc).throttlePct =
      Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
  }

  // Group HTTP series by (service, join value) and attach them to the matching namespace rows.
  /** @type {Map<string, any>} */
  const httpMap = new Map();
  /** @param {Record<string, string>} metric */
  const getHttp = (metric) => {
    const svc = String(metric[http.serviceLabel] || "");
    if (!wantedSet.has(svc)) return null;
    const join = http.joinBy === "none" ? "" : String(metric[http.joinLabel] || "").trim();
    const key = `${svc}:${join}`;
    if (!httpMap.has(key)) {
      httpMap.set(key, { service: svc, join, rps: 0, err5xx: 0, err4xx: 0, p95: null, p99: null });
    }
    return httpMap.get(key);
  };
  for (const { metric, value } of extractPromVector(resByKey.httpRq)) {
    const entry = getHttp(metric);
    if (!entry) continue;
    entry.rps += value;
    const cls = statusClass(metric[http.statusLabel]);
    if (cls === "5") entry.err5xx += value;
    if (cls === "4") entry.err4xx += value;
  }
  for (const { metric, value } of extractPromVector(resByKey.httpP95)) {
    const entry = getHttp(metric);
    if (entry && Number.isFinite(value)) entry.p95 = Math.round(value);
  }
  for (const { metric, value } of extractPromVector(resByKey.httpP99)) {
    const entry = getHttp(metric);
    if (entry && Number.isFinite(value)) entry.p99 = Math.round(value);
  }

  /** @param {any} entry */
  const httpTargets = (entry) => {
    const serviceRows = Array.from(svcMap.values()).filter(
      (r) => r.service === entry.service && r.namespace !== "-"
    );
    if (http.joinBy === "environment") {
      const matching = serviceRows.filter((r) => r.environment === entry.join);
      if (matching.length > 0) return matching;
      return namespaces.length === 0 ? [getRow("-", entry.service, entry.join)] : [];
    }
    if (http.joinBy === "namespace") {
      const matching = serviceRows.filter((r) => r.namespace === entry.join);
      if (matching.length > 0) return matching;
      if (!entry.join) return namespaces.length === 0 ? [getRow("-", entry.service)] : [];
      return namespaces.length === 0 || namespaces.includes(entry.join) ? [getRow(entry.join, entry.service)] : [];
    }
    // No join label: only an unambiguous single namespace row can own the traffic.
    return serviceRows.length === 1 ? serviceRows : [getRow("-", entry.service)];
  };

  for (const entry of httpMap.values()) {
    for (const row of httpTargets(entry)) {
      row.hasHttpMetrics = true;
      row.rps = Math.round(entry.rps * 100) / 100;
      row.err5xxRps = Math.round(entry.err5xx * 1000) / 1000;
      row.err4xxRps = Math.round(entry.err4xx * 1000) / 1000;
      row.err5xxPct =
        entry.rps > 0 ? Math.round((entry.err5xx / entry.rps) * 10000) / 100 : 0;
      row.err4xxPct =
        entry.rps > 0 ? Math.round((entry.err4xx / entry.rps) * 10000) / 100 : 0;
      row.p95Ms = entry.p95;
      row.p99Ms = entry.p99;
    }
  }

  // Ensure every explicitly picked service appears even when telemetry is idle/absent. Such a
  // row matched no series at all (wrong container name, or its queries failed): no data.
  for (const svc of services) {
    const hasRow = Array.from(svcMap.values()).some((r) => r.service === svc);
    if (!hasRow) getRow("-", svc).dataStatus = "NO_DATA";
  }

  for (const row of svcMap.values()) {
    const g = gapsBySvc.get(row.service);
    row.dataGaps = {
      failed: g ? Array.from(g.failed).sort() : [],
      partial: g ? Array.from(g.partial).sort() : [],
    };
    if (row.dataStatus !== "NO_DATA") {
      row.dataStatus = row.dataGaps.failed.length > 0 || row.dataGaps.partial.length > 0 ? "PARTIAL" : "OK";
    }
    if (typeof row.cpuCores === "number" && typeof row.cpuLimitCores === "number" && row.cpuLimitCores > 0) {
      row.cpuPct = Math.round((row.cpuCores / row.cpuLimitCores) * 1000) / 10;
    }
    if (typeof row.memBytes === "number" && typeof row.memLimitBytes === "number" && row.memLimitBytes > 0) {
      row.memPct = Math.round((row.memBytes / row.memLimitBytes) * 1000) / 10;
      if (typeof row.memProjected24hBytes === "number") {
        row.memProjected24hPct =
          Math.round((row.memProjected24hBytes / row.memLimitBytes) * 1000) / 10;
        const growthBytesPerHour = (row.memProjected24hBytes - row.memBytes) / 24;
        row.memGrowthMbPerHour =
          Math.round((growthBytesPerHour / (1024 * 1024)) * 10) / 10;
        if (growthBytesPerHour > 0 && row.memLimitBytes > row.memBytes) {
          const hoursToLimit = (row.memLimitBytes - row.memBytes) / growthBytesPerHour;
          if (hoursToLimit > 0 && hoursToLimit <= 48) {
            row.memHoursToLimit = Math.round(hoursToLimit * 10) / 10;
          }
        }
      }
    }
    rows.push(row);
  }

  return { services: rows, errors, gaps: Array.from(gapByKey.values()) };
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

  /** @type {DataGap[]} */
  const gaps = [];

  if (!gcpClient || projects.length === 0) {
    return { pubsub, sql, errors, gaps };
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
        gaps.push({ source: `gcp:pubsub:${projectId}`, status: "failed", detail: reasonText(undelivRes.reason) });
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
        gaps.push({ source: `gcp:pubsub:${projectId}`, status: "failed", detail: reasonText(ageRes.reason) });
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
        gaps.push({ source: `gcp:sql:${projectId}`, status: "failed", detail: reasonText(sqlListRes.reason) });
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
        gaps.push({ source: `gcp:sql:${projectId}`, status: "failed", detail: reasonText(sqlCpuRes.reason) });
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
        gaps.push({ source: `gcp:sql:${projectId}`, status: "failed", detail: reasonText(sqlConnRes.reason) });
      }

      for (const entry of sqlMap.values()) {
        sql.push(entry);
      }
    })
  );

  return { pubsub, sql, errors, gaps };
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
 * `minSweepGapMs` is the minimum time between two breached sweeps that both count toward a
 * rule's `requiredSweeps`; a breached sweep sooner than that keeps the current count.
 * @param {{ prevState?: any, signals: any, nowMs: number, cooldownMs?: number, maxSignalAgeMs?: number, minSweepGapMs?: number, includeCore?: boolean, includeServiceHealth?: boolean }} params
 */
/**
 * One gap per source; "failed" wins over "partial".
 * @param {unknown} list
 * @returns {Map<string, DataGap>}
 */
function indexGaps(list) {
  /** @type {Map<string, DataGap>} */
  const map = new Map();
  for (const g of Array.isArray(list) ? list : []) {
    if (!g || typeof g.source !== "string") continue;
    const prev = map.get(g.source);
    if (!prev || (prev.status === "partial" && g.status === "failed")) map.set(g.source, g);
  }
  return map;
}

const K8S_KIND_SOURCES = { Restart: "restarts", OOMKilled: "oom", ReplicaFailure: "replicaFailure", HPAMaxed: "hpaMaxed" };

/** Query keys behind each Service Health check. */
const SERVICE_CHECK_SOURCES = {
  "5xx": ["httpRq"],
  mem: ["memUse", "memLimit"],
  "mem-trend": ["memUse", "memLimit", "memProj24h"],
  cpu: ["cpuUse", "cpuLimit"],
  throttle: ["throttle"],
  latency: ["httpRq", "httpP95"],
};

/**
 * Core sources a rule id is read from; "grafana" and "gcp" stand for a sweep part that could not run at all.
 * @param {string} id
 */
function coreRuleSources(id) {
  const parts = String(id).split(":");
  switch (parts[0]) {
    case "k8s":
      return [K8S_KIND_SOURCES[parts[parts.length - 1]] || "waiting", "grafana"];
    case "redis":
      return ["redisMem", "grafana"];
    case "alert":
      return ["alerts", "grafana"];
    case "pubsub":
      return [`gcp:pubsub:${parts[1]}`, "gcp"];
    case "sql":
      return [`gcp:sql:${parts[1]}`, "gcp"];
    default:
      return [];
  }
}

/**
 * @param {Map<string, DataGap>} gaps
 * @param {string[]} sources
 * @returns {DataGap | null}
 */
function firstGap(gaps, sources) {
  const found = sources.map((src) => gaps.get(src)).filter(Boolean);
  return found.find((g) => g.status === "failed") || found[0] || null;
}

/** @param {DataGap} gap @param {boolean} noData */
function describeGap(gap, noData) {
  return `${noData ? "No data" : "Partial data"}: ${gap.source} ${gap.status === "failed" ? "failed" : "was partial"}${
    gap.detail ? ` (${gap.detail})` : ""
  }`;
}

export function evaluateSweep({
  prevState,
  signals,
  nowMs,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  maxSignalAgeMs = DEFAULT_MAX_SIGNAL_AGE_MS,
  minSweepGapMs = MIN_SWEEP_GAP_MS,
  includeCore = true,
  includeServiceHealth = true,
}) {
  const prevRulesById =
    prevState?.rulesById && typeof prevState.rulesById === "object"
      ? prevState.rulesById
      : {};
  const sweepNumber = includeCore
    ? Number(prevState?.sweepNumber || 0) + 1
    : Number(prevState?.sweepNumber || 0);
  const lastSweepAt = includeCore
    ? new Date(nowMs).toISOString()
    : prevState?.lastSweepAt || null;
  const serviceSweepNumber = includeServiceHealth
    ? Number(prevState?.serviceSweepNumber || 0) + 1
    : Number(prevState?.serviceSweepNumber || 0);
  const lastServiceSweepAt = includeServiceHealth
    ? new Date(nowMs).toISOString()
    : prevState?.lastServiceSweepAt || null;

  const kubeEvents = includeCore
    ? (signals?.kubeEvents || [])
        .filter(
          (k) =>
            k?.kind !== "OOMKilled" ||
            isWithinSignalWindow(k?.eventTime, nowMs, maxSignalAgeMs)
        )
        .map((k) => ({ ...k }))
    : [];
  const pubsub = includeCore ? (signals?.pubsub || []).map((p) => ({ ...p })) : [];
  const sql = includeCore ? (signals?.sql || []).map((s) => ({ ...s })) : [];
  const redis = includeCore ? (signals?.redis || []).map((r) => ({ ...r })) : [];
  const grafanaAlerts = includeCore
    ? (signals?.grafanaAlerts || [])
        .filter((a) => isWithinSignalWindow(a?.newStateDate, nowMs, maxSignalAgeMs))
        .map((a) => ({ ...a }))
    : [];
  const serviceHealth = includeServiceHealth
    ? (signals?.serviceHealth || []).map((s) => ({ ...s }))
    : [];

  // Sources that failed or came back partial this sweep. Rules read from them keep their last
  // state instead of resolving: missing data is not the same as healthy.
  const coreGaps = includeCore ? indexGaps(signals?.coreGaps) : new Map();
  const serviceGaps = includeServiceHealth ? indexGaps(signals?.serviceGaps) : new Map();
  /** @type {Map<string, { failed: Set<string>, partial: Set<string> }>} */
  const svcRowGaps = new Map();
  for (const sh of serviceHealth) {
    const entry = svcRowGaps.get(sh.service) || { failed: new Set(), partial: new Set() };
    for (const k of sh.dataGaps?.failed || []) entry.failed.add(k);
    for (const k of sh.dataGaps?.partial || []) entry.partial.add(k);
    svcRowGaps.set(sh.service, entry);
  }
  /**
   * Gap behind a Service Health rule id ("svc:<ns>:<service>:<check>").
   * @param {string} id
   * @returns {DataGap | null}
   */
  const serviceRuleGap = (id) => {
    const [, , service, suffix] = String(id).split(":");
    const keys = SERVICE_CHECK_SOURCES[suffix] || [];
    const row = svcRowGaps.get(service);
    for (const status of /** @type {const} */ (["failed", "partial"])) {
      const key = keys.find((k) => row?.[status].has(k));
      if (key) return { source: key, status, detail: serviceGaps.get(key)?.detail || "" };
    }
    return firstGap(serviceGaps, ["grafana"]);
  };

  /** @type {any[]} */
  const candidates = [];

  for (const k of kubeEvents) {
    const isRestart = k.kind === "Restart";
    const isHpa = k.kind === "HPAMaxed";
    const id = `k8s:${k.namespace}:${k.workload}:${k.kind}`;
    k.ruleId = id;
    // Restart rule is per pod: the worst pod of the workload decides. HPA rules track the replica count.
    const val = isRestart ? Number(k.maxPodRestarts ?? k.restarts ?? 0) : isHpa ? Number(k.value || 1) : 1;
    const breached = isRestart ? val >= 3 : true;
    candidates.push({
      id,
      kind: "k8s",
      service: k.workload,
      scope: k.namespace,
      scopeKind: "ns",
      source: "Thanos",
      ruleText: isRestart
        ? `Pod restarts >= 3 in 6h on one pod (${k.workload})`
        : isHpa
        ? `HPA at maxReplicas and still wants more pods (${k.workload})`
        : `Kubernetes ${k.kind} (${k.workload})`,
      value: val,
      // A busy HPA touches its max briefly during spikes: require it to stay there for two sweeps.
      requiredSweeps: isRestart || isHpa ? 2 : 1,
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
    // memoryPct is null when maxmemory is unset (no limit). Evictions are expected for LRU caches,
    // so they only flag a warning; the rule fires on memory pressure against maxmemory.
    const highMem = typeof r.memoryPct === "number" && r.memoryPct >= 85;
    const evicting = Number(r.evictions5m || 0) > 0;
    const breached = highMem;
    r.warn = highMem || evicting;
    candidates.push({
      id,
      kind: "redis",
      service: r.name,
      scope: r.namespace,
      scopeKind: "ns",
      source: "Thanos Redis",
      ruleText: "Redis memory >= 85% of maxmemory",
      value: typeof r.memoryPct === "number" ? r.memoryPct : 0,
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

  for (const sh of serviceHealth) {
    const ns = sh.namespace || "-";
    const svcChecks = [
      {
        suffix: "5xx",
        present: sh.hasHttpMetrics === true,
        breached: sh.rps >= 0.5 && sh.err5xxPct >= 5,
        value: sh.err5xxPct,
        ruleText: `HTTP 5xx >= 5% (with >= 0.5 rps)`,
        symptom: `${sh.service} (${ns}) 5xx error rate at ${sh.err5xxPct}% (${sh.err5xxRps}/${sh.rps} rps)`,
      },
      {
        suffix: "mem",
        present: typeof sh.memPct === "number",
        breached: typeof sh.memPct === "number" && sh.memPct >= 85,
        value: typeof sh.memPct === "number" ? sh.memPct : 0,
        ruleText: `Container memory >= 85% of limit`,
        symptom: `${sh.service} (${ns}) memory at ${sh.memPct ?? "-"}% of limit`,
      },
      {
        suffix: "mem-trend",
        present: typeof sh.memProjected24hPct === "number",
        breached: isMemTrendBreached(sh),
        value: typeof sh.memProjected24hPct === "number" ? sh.memProjected24hPct : 0,
        ruleText: "Memory projected >= 100% of limit within 24h (6h predict_linear)",
        symptom: `${sh.service} (${ns}) memory at ${sh.memPct ?? "-"}% (+${sh.memGrowthMbPerHour ?? "-"} MiB/h), projected ${sh.memProjected24hPct ?? "-"}% in 24h (~${sh.memHoursToLimit ?? "-"}h to 100%)`,
      },
      {
        suffix: "cpu",
        present: typeof sh.cpuPct === "number",
        breached: typeof sh.cpuPct === "number" && sh.cpuPct >= 85,
        value: typeof sh.cpuPct === "number" ? sh.cpuPct : 0,
        ruleText: `Container CPU >= 85% of limit`,
        symptom: `${sh.service} (${ns}) CPU at ${sh.cpuPct ?? "-"}% of limit`,
      },
      {
        suffix: "throttle",
        present: typeof sh.throttlePct === "number",
        breached: typeof sh.throttlePct === "number" && sh.throttlePct >= 25,
        value: typeof sh.throttlePct === "number" ? sh.throttlePct : 0,
        ruleText: `CPU CFS throttled >= 25%`,
        symptom: `${sh.service} (${ns}) CPU throttling at ${sh.throttlePct ?? "-"}%`,
      },
      {
        suffix: "latency",
        present: typeof sh.p95Ms === "number",
        breached: sh.rps >= 0.5 && typeof sh.p95Ms === "number" && sh.p95Ms >= 2000,
        value: typeof sh.p95Ms === "number" ? sh.p95Ms : 0,
        ruleText: `Latency p95 >= 2000ms (with >= 0.5 rps)`,
        symptom: `${sh.service} (${ns}) p95 latency at ${sh.p95Ms ?? "-"}ms (p99 ${sh.p99Ms ?? "-"}ms)`,
      },
    ];
    let hasCritical = false;
    let hasWarn =
      Number(sh.restarts6h || 0) >= 1 ||
      (typeof sh.memPct === "number" && sh.memPct >= 80) ||
      (typeof sh.cpuPct === "number" && sh.cpuPct >= 80) ||
      (typeof sh.throttlePct === "number" && sh.throttlePct >= 15) ||
      (sh.rps >= 0.5 && sh.err5xxPct >= 1) ||
      (sh.rps >= 0.5 && typeof sh.p95Ms === "number" && sh.p95Ms >= 1000);
    const failedKeys = new Set(sh.dataGaps?.failed || []);
    const partialKeys = new Set(sh.dataGaps?.partial || []);
    const rowNoData = sh.dataStatus === "NO_DATA";
    for (const chk of svcChecks) {
      // A check only lacks data when its value is missing because a query failed or was partial;
      // a missing value with complete data is genuine (no traffic, no limit set).
      const keys = SERVICE_CHECK_SOURCES[chk.suffix] || [];
      const gapKey = keys.find((k) => failedKeys.has(k)) || keys.find((k) => partialKeys.has(k)) || "";
      const noData = rowNoData || (!chk.present && Boolean(gapKey));
      const gap = gapKey
        ? {
            source: gapKey,
            status: failedKeys.has(gapKey) ? "failed" : "partial",
            detail: serviceGaps.get(gapKey)?.detail || "",
          }
        : null;
      const dataStatus = noData ? "NO_DATA" : gap ? "PARTIAL" : "OK";
      const dataNote = gap
        ? describeGap(/** @type {DataGap} */ (gap), noData)
        : rowNoData
        ? "No data: no series for this container in any query (check the service name)"
        : "";
      if (chk.breached && chk.suffix !== "latency" && chk.suffix !== "mem-trend") {
        hasCritical = true;
      } else if (chk.breached) {
        hasWarn = true;
      }
      candidates.push({
        id: `svc:${ns}:${sh.service}:${chk.suffix}`,
        kind: "service",
        service: sh.service,
        scope: ns,
        scopeKind: "ns",
        source: "Service Health",
        ruleText: chk.ruleText,
        value: chk.value,
        requiredSweeps: 2,
        breached: chk.breached,
        suppressedReason: "",
        exploreUrl: "",
        symptom: chk.symptom,
        noData,
        dataStatus,
        dataNote,
      });
    }
    sh.severity = hasCritical ? "CRITICAL" : hasWarn ? "WARN" : rowNoData ? "NO_DATA" : "OK";
  }

  /** @type {Record<string, any>} */
  const nextRulesById = {};
  /** @type {any[]} */
  const rules = [];
  /** @type {any[]} */
  const newlyEligibleRules = [];

  // Collapse candidates sharing a rule id (e.g. several sources for one workload): a breached
  // candidate beats a healthy one, then the higher value wins, independent of input order.
  /** @type {Map<string, any>} */
  const candidatesById = new Map();
  for (const c of candidates) {
    const prior = candidatesById.get(c.id);
    if (
      !prior ||
      (c.breached && !prior.breached) ||
      (c.breached === prior.breached && Number(c.value) > Number(prior.value))
    ) {
      candidatesById.set(c.id, c);
    }
  }

  const sweepGapMs =
    Number.isFinite(Number(minSweepGapMs)) && Number(minSweepGapMs) >= 0
      ? Number(minSweepGapMs)
      : MIN_SWEEP_GAP_MS;

  for (const c of candidatesById.values()) {
    const prev = prevRulesById[c.id] || {};
    const noData = Boolean(c.noData);
    let dataStatus = c.dataStatus || "OK";
    let dataNote = c.dataNote || "";
    if (c.kind !== "service") {
      const gap = firstGap(coreGaps, coreRuleSources(c.id));
      if (gap) {
        dataStatus = "PARTIAL";
        dataNote = describeGap(gap, false);
      }
    }
    const prevHistory = Array.isArray(prev.history) ? prev.history : [];
    const history = noData ? prevHistory : [...prevHistory, c.value].slice(-12);
    const prevConsecutive = Number(prev.consecutiveSweeps || 0);
    const prevCountedAt = Number(prev.lastCountedAt || 0);
    let consecutiveSweeps = 0;
    let lastCountedAt = 0;
    if (noData) {
      // Without data the persistence counter neither advances nor resets.
      consecutiveSweeps = prevConsecutive;
      lastCountedAt = prevCountedAt;
    } else if (c.breached) {
      const tooSoon =
        prevConsecutive > 0 && prevCountedAt > 0 && nowMs - prevCountedAt < sweepGapMs;
      consecutiveSweeps = tooSoon ? prevConsecutive : prevConsecutive + 1;
      lastCountedAt = tooSoon ? prevCountedAt : nowMs;
    }
    const isMuted = Boolean(prev.mutedUntil && prev.mutedUntil > nowMs);

    let nextState = "OK";
    if (isMuted) {
      nextState = "MUTED";
    } else if (noData) {
      nextState = prev.state === "FIRING" || prev.state === "INVESTIGATING" ? prev.state : "NO_DATA";
    } else if (c.breached && consecutiveSweeps >= c.requiredSweeps) {
      nextState =
        prev.state === "INVESTIGATING" ? "INVESTIGATING" : "FIRING";
    }

    const lastTriggeredAt = Number(prev.lastTriggeredAt || 0);
    const inCooldown = Boolean(
      lastTriggeredAt && nowMs - lastTriggeredAt < cooldownMs
    );
    // Fire starts in the last day: OK -> FIRING transitions, not a held or muted rule firing on.
    const startsSoFar = (Array.isArray(prev.fireStarts) ? prev.fireStarts : [])
      .map(Number)
      .filter((t) => Number.isFinite(t) && nowMs - t < FLAP_WINDOW_MS);
    const startedNow =
      nextState === "FIRING" &&
      prev.state !== "FIRING" &&
      prev.state !== "INVESTIGATING" &&
      prev.state !== "MUTED";
    const fireStarts = startedNow ? [...startsSoFar, nowMs] : startsSoFar;
    const flapping = fireStarts.length >= FLAP_MIN_STARTS;
    const eligibleForAi =
      nextState === "FIRING" &&
      prev.state !== "FIRING" &&
      prev.state !== "INVESTIGATING" &&
      !inCooldown &&
      !flapping;

    let cooldownNote = "Ready";
    if (isMuted) {
      const minsLeft = Math.max(1, Math.ceil((prev.mutedUntil - nowMs) / 60000));
      cooldownNote = `Muted (${minsLeft}m left)`;
    } else if (noData) {
      cooldownNote = nextState === "NO_DATA" ? dataNote : `${dataNote}; holding the last state`;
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
    } else if (nextState === "FIRING" && flapping) {
      cooldownNote = `Flapping (${fireStarts.length} starts in 24h): AI trigger suppressed`;
    } else if (nextState === "FIRING") {
      cooldownNote = "Eligible for AI trigger";
    } else {
      cooldownNote = "Nominal";
    }

    let firingSince = null;
    if (nextState !== "OK" && nextState !== "NO_DATA") {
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
      lastCountedAt,
      requiredSweeps: c.requiredSweeps,
      persistence: `${Math.min(consecutiveSweeps, c.requiredSweeps)}/${c.requiredSweeps} sweeps`,
      mutedUntil: isMuted ? prev.mutedUntil : 0,
      lastTriggeredAt,
      lastSessionId: prev.lastSessionId || null,
      cooldownNote,
      eligibleForAi,
      exploreUrl: c.exploreUrl,
      symptom: c.symptom,
      dataStatus,
      dataNote,
      fireStarts,
      flapping,
      chronic:
        (nextState === "FIRING" || nextState === "INVESTIGATING") &&
        Boolean(firingSince) &&
        nowMs - Date.parse(String(firingSince)) >= CHRONIC_FIRING_MS,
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

  // Carry over previously muted/investigating rules absent from the current partial sweep,
  // and keep untouched track rules verbatim when running core-only or services-only sweeps.
  const isServiceRule = (id, prev) =>
    prev?.kind === "service" || String(id).startsWith("svc:");
  for (const [id, prev] of Object.entries(prevRulesById)) {
    if (nextRulesById[id]) continue;
    if (
      (isServiceRule(id, prev) && !includeServiceHealth) ||
      (!isServiceRule(id, prev) && !includeCore)
    ) {
      nextRulesById[id] = prev;
      rules.push(prev);
      continue;
    }
    const stillMuted = Boolean(prev?.mutedUntil && prev.mutedUntil > nowMs);
    // Absent because its source failed or was partial, not because it recovered: keep it as it was.
    const gap = isServiceRule(id, prev) ? serviceRuleGap(id) : firstGap(coreGaps, coreRuleSources(id));
    if (gap) {
      const note = describeGap(gap, gap.status === "failed");
      const held = {
        ...prev,
        state: stillMuted ? "MUTED" : prev?.state === "MUTED" ? "OK" : prev?.state || "OK",
        dataStatus: gap.status === "failed" ? "NO_DATA" : "PARTIAL",
        dataNote: note,
        cooldownNote: `${note}; holding the last state`,
        eligibleForAi: false,
      };
      nextRulesById[id] = held;
      rules.push(held);
      continue;
    }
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
    lastSweepAt,
    serviceSweepNumber,
    lastServiceSweepAt,
    rulesById: nextRulesById,
  };

  return {
    nextState,
    rules,
    kubeEvents,
    pubsub,
    sql,
    redis,
    serviceHealth,
    newlyEligibleRules,
  };
}
