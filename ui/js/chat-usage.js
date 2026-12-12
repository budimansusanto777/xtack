// @ts-check
// Token usage normalization and formatting for chat turns and session totals.

// Alias map covering both known CLI usage shapes (agy step/result usage, Claude
// Anthropic API usage) without assuming either engine's exact key set.
const USAGE_FIELD_ALIASES = {
  input: ["input_tokens", "inputTokens", "prompt_tokens"],
  cacheWrite: [
    "cache_write_tokens",
    "cache_creation_input_tokens",
    "cacheCreationTokens",
    "cache_creation_tokens",
  ],
  cacheRead: ["cache_read_tokens", "cache_read_input_tokens", "cacheReadTokens"],
  thinking: ["thinking_tokens", "thinkingTokens", "reasoning_tokens"],
  output: ["output_tokens", "outputTokens", "completion_tokens"],
  total: ["total_tokens", "totalTokens"],
};

const USAGE_FIELD_LABELS = {
  input: "in",
  cacheWrite: "cache write",
  cacheRead: "cache read",
  thinking: "thinking",
  output: "out",
  total: "total",
};

/**
 * Normalize an engine-specific usage object into `{ input, output, thinking,
 * cacheRead, cacheWrite, total }`, keeping only fields that are present and
 * non-zero (so the caller can render "omit if zero/absent" cleanly).
 * @param {Record<string, any> | null | undefined} raw
 */
export function normalizeUsage(raw) {
  /** @type {Record<string, number>} */
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [field, aliases] of Object.entries(USAGE_FIELD_ALIASES)) {
    for (const key of aliases) {
      const val = Number(raw[key]);
      if (Number.isFinite(val) && val !== 0) {
        out[field] = val;
        break;
      }
    }
  }
  return out;
}

/** @param {Record<string, number>} usage */
export function formatUsageLine(usage) {
  if (!usage || Object.keys(usage).length === 0) return "";
  const order = ["input", "cacheRead", "cacheWrite", "thinking", "output", "total"];
  return order
    .filter((field) => usage[field])
    .map((field) => `${usage[field].toLocaleString()} ${USAGE_FIELD_LABELS[field]}`)
    .join(" / ");
}

/** Sum normalized usage across every turn in the session that has one. */
export function sumSessionUsage(turns = []) {
  /** @type {Record<string, number>} */
  const totals = {};
  for (const t of turns) {
    const normalized = normalizeUsage(t?.usage);
    for (const [field, val] of Object.entries(normalized)) {
      totals[field] = (totals[field] || 0) + val;
    }
  }
  return totals;
}
