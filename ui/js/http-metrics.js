// @ts-check
// Service Health HTTP signals (RPS, 4xx/5xx, p95/p99): which Prometheus series hold request
// counts and latency, and which labels name the service and tie its traffic to a namespace or
// an environment. Teams expose these differently (Envoy with relabeled labels, Istio, ...), so
// the mapping lives in the Observability scope (settings.local.json ->
// observabilityScope.httpMetrics). Shared by the server (queries) and the browser (Edit Scope
// editor and the PromQL preview), so it has no DOM or Node dependencies.

const METRIC_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MATCHER = String.raw`[a-zA-Z_][a-zA-Z0-9_]*\s*(?:=~|!~|!=|=)\s*"(?:[^"\\]|\\.)*"`;
const MATCHERS_RE = new RegExp(String.raw`^\s*${MATCHER}\s*(?:,\s*${MATCHER}\s*)*$`);
const MAX_MATCHERS_CHARS = 300;

/** How HTTP series are tied to Kubernetes rows: by an environment label, a namespace label, or not at all. */
export const HTTP_JOIN_MODES = ["environment", "namespace", "none"];

/**
 * @typedef {{
 *   requestsMetric: string,
 *   statusLabel: string,
 *   latencyBucketMetric: string,
 *   latencyUnit: "ms" | "s",
 *   serviceLabel: string,
 *   joinBy: "environment" | "namespace" | "none",
 *   joinLabel: string,
 *   extraMatchers: string,
 * }} HttpMetrics
 */

/** Starting points for the editor. A preset is copied into the scope, never referenced. */
export const HTTP_METRIC_PRESETS = Object.freeze({
  envoy: Object.freeze({
    label: "Envoy with service and environment labels",
    requestsMetric: "envoy_cluster_upstream_rq_xx",
    statusLabel: "envoy_response_code_class",
    latencyBucketMetric: "envoy_cluster_upstream_rq_time_bucket",
    latencyUnit: "ms",
    serviceLabel: "service",
    joinBy: "environment",
    joinLabel: "environment",
    extraMatchers: "",
  }),
  istio: Object.freeze({
    label: "Istio",
    requestsMetric: "istio_requests_total",
    statusLabel: "response_code",
    latencyBucketMetric: "istio_request_duration_milliseconds_bucket",
    latencyUnit: "ms",
    serviceLabel: "destination_workload",
    joinBy: "namespace",
    joinLabel: "destination_workload_namespace",
    extraMatchers: 'reporter="destination"',
  }),
  none: Object.freeze({
    label: "No HTTP metrics",
    requestsMetric: "",
    statusLabel: "code",
    latencyBucketMetric: "",
    latencyUnit: "ms",
    serviceLabel: "service",
    joinBy: "none",
    joinLabel: "",
    extraMatchers: "",
  }),
});

/** Used until a scope sets its own mapping (the behavior before the mapping was configurable). */
export const DEFAULT_HTTP_METRICS = Object.freeze(
  /** @type {HttpMetrics} */ ((({ label, ...fields }) => fields)(HTTP_METRIC_PRESETS.envoy))
);

/**
 * Field-level problems with a mapping, for the editor. An empty list means it is valid.
 * @param {any} raw
 * @returns {Array<{ field: string, message: string }>}
 */
export function validateHttpMetrics(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const errors = [];
  /** @param {string} field @param {string} message */
  const fail = (field, message) => errors.push({ field, message });
  const str = (/** @type {string} */ k) => String(src[k] ?? "").trim();
  if (str("requestsMetric") && !METRIC_RE.test(str("requestsMetric"))) {
    fail("requestsMetric", "Requests counter must be a Prometheus metric name (or empty to skip RPS and errors).");
  }
  if (!LABEL_RE.test(str("statusLabel"))) fail("statusLabel", "Status label must be a Prometheus label name.");
  if (str("latencyBucketMetric") && !METRIC_RE.test(str("latencyBucketMetric"))) {
    fail("latencyBucketMetric", "Latency histogram must be a Prometheus metric name (or empty to skip p95/p99).");
  }
  if (!["ms", "s"].includes(str("latencyUnit"))) fail("latencyUnit", 'Latency unit must be "ms" or "s".');
  if (!LABEL_RE.test(str("serviceLabel"))) fail("serviceLabel", "Service label must be a Prometheus label name.");
  if (!HTTP_JOIN_MODES.includes(str("joinBy"))) {
    fail("joinBy", 'Join must be "environment", "namespace", or "none".');
  } else if (str("joinBy") !== "none" && !LABEL_RE.test(str("joinLabel"))) {
    fail("joinLabel", "Join label must be a Prometheus label name.");
  }
  const extra = str("extraMatchers");
  if (extra && (extra.length > MAX_MATCHERS_CHARS || !MATCHERS_RE.test(extra))) {
    fail("extraMatchers", 'Extra matchers must look like label="value", other=~"a|b".');
  }
  return errors;
}

/**
 * Valid mapping: an absent mapping yields the defaults, and each invalid field falls back to its
 * default so one typo cannot break every Service Health query.
 * @param {any} raw
 * @returns {HttpMetrics}
 */
export function normalizeHttpMetrics(raw) {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_HTTP_METRICS };
  const bad = new Set(validateHttpMetrics(raw).map((e) => e.field));
  /** @param {keyof HttpMetrics} field */
  const pick = (field) => (bad.has(field) ? DEFAULT_HTTP_METRICS[field] : String(raw[field] ?? "").trim());
  const joinBy = /** @type {HttpMetrics["joinBy"]} */ (pick("joinBy"));
  return {
    requestsMetric: pick("requestsMetric"),
    statusLabel: pick("statusLabel"),
    latencyBucketMetric: pick("latencyBucketMetric"),
    latencyUnit: /** @type {HttpMetrics["latencyUnit"]} */ (pick("latencyUnit")),
    serviceLabel: pick("serviceLabel"),
    joinBy,
    joinLabel: joinBy === "none" ? "" : pick("joinLabel") || DEFAULT_HTTP_METRICS.joinLabel,
    extraMatchers: pick("extraMatchers"),
  };
}

/** @param {string[]} values */
function regexAlternation(values) {
  return values.map((v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\\\${c}`)).join("|");
}

/**
 * Label matcher that narrows HTTP series to the scoped environments or namespaces ("" = no narrowing).
 * @param {any} mapping
 * @param {{ environments?: string[], namespaces?: string[] }} scope
 */
export function httpJoinMatcher(mapping, scope = {}) {
  const m = normalizeHttpMetrics(mapping);
  const envs = (scope.environments || []).filter(Boolean);
  const namespaces = (scope.namespaces || []).filter(Boolean);
  if (m.joinBy === "environment" && envs.length > 0) {
    return envs.length === 1 ? `${m.joinLabel}="${envs[0]}"` : `${m.joinLabel}=~"${regexAlternation(envs)}"`;
  }
  if (m.joinBy === "namespace" && namespaces.length > 0) {
    return `${m.joinLabel}=~"${regexAlternation(namespaces)}"`;
  }
  return "";
}

/**
 * PromQL for request rate by status, and p95/p99 latency in milliseconds.
 * @param {any} mapping
 * @param {{ serviceMatcher: string, joinMatcher?: string, window: string }} opts
 *   serviceMatcher is the operator and value for the service label, e.g. `=~"a|b"`.
 * @returns {Array<{ key: "httpRq" | "httpP95" | "httpP99", query: string }>}
 */
export function buildHttpQueries(mapping, opts) {
  const m = normalizeHttpMetrics(mapping);
  const matchers = [`${m.serviceLabel}${opts.serviceMatcher}`, opts.joinMatcher || "", m.extraMatchers]
    .filter(Boolean)
    .join(", ");
  const by = m.joinBy === "none" ? [m.serviceLabel] : [m.serviceLabel, m.joinLabel];
  /** @type {Array<{ key: "httpRq" | "httpP95" | "httpP99", query: string }>} */
  const out = [];
  if (m.requestsMetric) {
    out.push({
      key: "httpRq",
      query: `sum by (${[...by, m.statusLabel].join(", ")}) (rate(${m.requestsMetric}{${matchers}}[${opts.window}]))`,
    });
  }
  if (m.latencyBucketMetric) {
    const toMs = m.latencyUnit === "s" ? " * 1000" : "";
    for (const [key, q] of /** @type {const} */ ([
      ["httpP95", "0.95"],
      ["httpP99", "0.99"],
    ])) {
      out.push({
        key,
        query: `histogram_quantile(${q}, sum by (${[...by, "le"].join(", ")}) (rate(${m.latencyBucketMetric}{${matchers}}[${opts.window}])))${toMs}`,
      });
    }
  }
  return out;
}

/**
 * Status class ("2", "4", "5") from a status label value such as "5", "503", or "5xx".
 * @param {unknown} value
 */
export function statusClass(value) {
  return String(value ?? "").trim().charAt(0);
}
