// @ts-check
// Per-turn engine and model routing for `hybrid` presets.
import { CHAT_ROLES, HYBRID_DEFAULT_ROLE_ENGINES } from "./chat-presets.mjs";

const HYBRID_CREATE_TICKET_RE =
  /^\/xtack-create-ticket\b|\b(?:create|file|open|make|buat|bikin)\s+(?:a\s+|new\s+)?(?:phab(?:ricator)?\s+)?(?:ticket|tiket)s?\b/i;
const HYBRID_MCP_COMMAND_RE =
  /^\/xtack-(?:investigate|post-deploy|create-ticket)\b|^\/xtack-review-pr\s+D\d+\b/i;
const HYBRID_MCP_DOMAIN_RE =
  /\b(?:phabricator|maniphest|conduit|differential|grafana|loki|promql|prometheus|alertmanager|bigquery|bq|cloud\s*sql|cloud\s*logging|cloud\s*monitoring|gcp)\b|\b[TD]\d{3,}\b/i;
/** Short follow-up confirmation ("yes", "ok", "lanjut", "1."). Also used by the ship policy. */
export const HYBRID_FOLLOWUP_ACK_RE =
  /^(?:[1-9]\.?|y|ya|yes|ok|oke|okay|go|confirm|proceed|lanjut|gas|boleh|setuju)(?:[.,!?\s]+(?:aja|saja|dong|deh|please|y|ya|yes|ok|oke|okay|go|confirm|proceed|lanjut|gas|boleh|setuju))*[.!?]*$/i;

/**
 * Pick the runtime engine for one turn under a `hybrid` preset:
 * MCP-heavy turns (Phabricator, Grafana, GCP/BigQuery, ticket creation) run on `agy`;
 * short follow-up confirmations keep the previous engine; other turns run on `claude`.
 * @param {string} prompt
 * @param {"agy" | "claude" | null} [previousEngine]
 * @returns {"agy" | "claude"}
 */
export function pickHybridEngine(prompt, previousEngine = null) {
  const text = String(prompt || "").trim();
  if (!text) return "claude";
  if (
    HYBRID_MCP_COMMAND_RE.test(text) ||
    HYBRID_MCP_DOMAIN_RE.test(text) ||
    HYBRID_CREATE_TICKET_RE.test(text)
  ) {
    return "agy";
  }
  if (previousEngine === "agy" && HYBRID_FOLLOWUP_ACK_RE.test(text)) {
    return "agy";
  }
  return "claude";
}

/**
 * Pick the concrete model ID for a hybrid turn based on the routed engine and prompt intent.
 * @param {Record<string, any>} preset
 * @param {"agy" | "claude"} effectiveEngine
 * @param {string} prompt
 */
export function pickHybridTurnModel(preset, effectiveEngine, prompt) {
  const roleEngines = preset?.roleEngines || HYBRID_DEFAULT_ROLE_ENGINES;
  const models = preset?.models || {};
  const text = String(prompt || "");
  if (effectiveEngine === "agy") {
    let preferredRole = "investigator";
    if (/^\/xtack-review-pr\s+D\d+|\bD\d{3,}\b|differential/i.test(text)) {
      preferredRole = "reviewer";
    } else if (HYBRID_CREATE_TICKET_RE.test(text) || /\bT\d{3,}\b|maniphest/i.test(text)) {
      preferredRole = "explorer";
    }
    if (roleEngines[preferredRole] === "agy" && models[preferredRole]) {
      return models[preferredRole];
    }
    const firstAgyRole = CHAT_ROLES.find((r) => roleEngines[r] === "agy" && models[r]);
    return (
      (firstAgyRole ? models[firstAgyRole] : null) ||
      preset?.mcpModel ||
      "gemini-4-neon-high"
    );
  }
  if (roleEngines.chief === "claude" && models.chief) return models.chief;
  const firstClaudeRole = CHAT_ROLES.find((r) => roleEngines[r] === "claude" && models[r]);
  return (firstClaudeRole ? models[firstClaudeRole] : null) || "sonnet";
}
