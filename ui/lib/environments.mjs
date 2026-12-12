// @ts-check
// Environment rules: which environment (prod, staging, ...) a Kubernetes namespace belongs to.
// Teams name namespaces differently, so the rules live in the Observability scope
// (settings.local.json -> observabilityScope.environments) and the defaults below only cover
// the common "-prod" / "-stg" / "-sandbox" / "-dev" suffix convention.

/** Bucket for namespaces that match no rule. Reserved: a rule cannot use this name. */
export const OTHER_ENVIRONMENT = "other";
export const MAX_ENVIRONMENT_RULES = 12;
const MAX_PATTERN_CHARS = 200;
// Names double as the value of the Envoy `environment` label in Service Health queries,
// so they stay label-value safe.
const ENV_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;

/** @typedef {{ name: string, namespacePattern: string }} EnvironmentRule */

/** @type {ReadonlyArray<EnvironmentRule>} */
export const DEFAULT_ENVIRONMENT_RULES = Object.freeze([
  Object.freeze({ name: "prod", namespacePattern: "-(prod|prd|production)$" }),
  Object.freeze({ name: "stg", namespacePattern: "-(stg|staging)$" }),
  Object.freeze({ name: "sandbox", namespacePattern: "-(sandbox|sbx)$" }),
  Object.freeze({ name: "dev", namespacePattern: "-(dev|development)$" }),
]);

/**
 * Validate environment rules. `undefined` means "never configured" and yields the defaults;
 * an empty array means "no environments" and is kept. Invalid rules are dropped.
 * @param {unknown} raw
 * @returns {EnvironmentRule[]}
 */
export function normalizeEnvironmentRules(raw) {
  if (!Array.isArray(raw)) return DEFAULT_ENVIRONMENT_RULES.map((r) => ({ ...r }));
  /** @type {EnvironmentRule[]} */
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const name = String(item?.name ?? "").trim();
    const namespacePattern = String(item?.namespacePattern ?? "").trim();
    const lower = name.toLowerCase();
    if (!ENV_NAME_RE.test(name) || lower === OTHER_ENVIRONMENT || seen.has(lower)) continue;
    if (!namespacePattern || namespacePattern.length > MAX_PATTERN_CHARS) continue;
    try {
      new RegExp(namespacePattern, "i");
    } catch {
      continue;
    }
    seen.add(lower);
    out.push({ name, namespacePattern });
    if (out.length >= MAX_ENVIRONMENT_RULES) break;
  }
  return out;
}

/**
 * Classifier from namespace to environment name: the first matching rule wins (case-insensitive),
 * and "" means no rule matched.
 * @param {unknown} rules
 * @returns {(namespace: string) => string}
 */
export function createEnvironmentClassifier(rules) {
  const compiled = normalizeEnvironmentRules(rules).map((r) => ({
    name: r.name,
    re: new RegExp(r.namespacePattern, "i"),
  }));
  return (namespace) => {
    const ns = String(namespace || "");
    for (const c of compiled) {
      if (c.re.test(ns)) return c.name;
    }
    return "";
  };
}
