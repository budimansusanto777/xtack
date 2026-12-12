// @ts-check
// Public entry point for the chat CLI helpers. Each concern lives in its own module:
//   chat-presets.mjs      constants, ID validation, default presets, sanitizePreset
//   chat-routing.mjs      hybrid per-turn engine/model routing
//   chat-stream.mjs       CLI stream-json/`agy models` parsing, SSE writing
//   chat-exec.mjs         CLI binary lookup and one-shot CLI execution
//   chat-ship-policy.mjs  AGY read-only command rules and confirmed ship allow rules
//   chat-handoff.mjs      prior-turn handoff text
//   chat-agents.mjs       Claude `--agents` JSON
//   chat-workspace.mjs    requested workspace directory validation
export {
  AGY_MODES,
  CHAT_ROLES,
  CLAUDE_MODEL_ALIASES,
  ENGINES,
  HYBRID_DEFAULT_ROLE_ENGINES,
  MAX_ATTACHMENT_BYTES,
  SAFE_ID_RE,
  buildDefaultPresets,
  pickPreferredModel,
  sanitizePreset,
  validateSafeId,
} from "./chat-presets.mjs";
export { pickHybridEngine, pickHybridTurnModel } from "./chat-routing.mjs";
export {
  normalizeCliStreamLine,
  parseAgyModels,
  sendSse,
  stripAnsi,
} from "./chat-stream.mjs";
export { buildExecEnv, execText, resolveCliBinary } from "./chat-exec.mjs";
export {
  AGY_READ_ONLY_COMMAND_ALLOW_RULES,
  buildAgyConfirmedShipAllowRules,
} from "./chat-ship-policy.mjs";
export { buildHybridHandoff } from "./chat-handoff.mjs";
export { buildClaudeAgentsJson } from "./chat-agents.mjs";
export {
  isExistingDir,
  resolveRequestedWorkspaceDir,
  resolveRequestedWorkspaceDirs,
} from "./chat-workspace.mjs";
