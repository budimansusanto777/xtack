// @ts-check
// Build the `agy` and `claude` CLI argument lists (permissions, dirs, prompt) for one chat turn.
import fs from "node:fs";
import path from "node:path";
import { CHAT_ROLES } from "./chat-presets.mjs";
import { pickHybridTurnModel } from "./chat-routing.mjs";
import {
  AGY_READ_ONLY_COMMAND_ALLOW_RULES,
  buildAgyConfirmedShipAllowRules,
} from "./chat-ship-policy.mjs";
import { buildClaudeAgentsJson } from "./chat-agents.mjs";

const AGY_READ_ONLY_MCP_ALLOW_RULES = [
  "mcp(xtack_xtack-grafana/*)",
  "mcp(xtack_xtack-gcp/*)",
  "mcp(xtack_xtack-phabricator/phab_get_task)",
  "mcp(xtack_xtack-phabricator/phab_search_tasks)",
  "mcp(xtack_xtack-phabricator/phab_get_diff)",
];
// AGY CLI 1.2.2+ rejects `unsandboxed(...)` allow rules; use `command(...)` rules only.
const AGY_TURN_COMMAND_ALLOW_RULES = [
  ...AGY_READ_ONLY_COMMAND_ALLOW_RULES,
  "command(ls)",
  "command(find)",
  "command(rg)",
  "command(grep)",
  "command(cat)",
  "command(head)",
  "command(tail)",
  "command(wc)",
];
const AGY_PHAB_ALLOW_RULE = "mcp(xtack_xtack-phabricator/phab_create_task)";

/** `read_file(...)` allow rules for the plugin install and source directories. */
function buildAgyPluginReadRules(installDir, pluginDir) {
  const agyPluginReadDirs = new Set();
  for (const dir of [installDir, pluginDir]) {
    if (dir && fs.existsSync(dir)) {
      agyPluginReadDirs.add(fs.realpathSync(dir));
    }
  }
  return Array.from(agyPluginReadDirs).map(
    (dir) => `read_file(${dir})`
  );
}

/**
 * Arguments for a headless `agy -p` turn.
 * @param {{
 *   commandPrompt: string, contextBlock: string, prompt: string,
 *   priorTurns: Array<Record<string, any>>, mode: string, targetModel: string,
 *   targetDirs: string[], workspaceDir: string, reviewsWriteDir: string,
 *   attachDirForCli: string | null, sessionContextFile?: string | null,
 *   resumeConvId: string | null, homeDir: string, installDir: string, pluginDir: string,
 * }} turn
 * @returns {string[]}
 */
export function buildAgyTurnArgs({
  commandPrompt,
  contextBlock,
  prompt,
  priorTurns,
  mode,
  targetModel,
  targetDirs,
  workspaceDir,
  reviewsWriteDir,
  attachDirForCli,
  sessionContextFile = null,
  resumeConvId,
  homeDir,
  installDir,
  pluginDir,
}) {
  const args = [];
  const agyPluginReadRules = buildAgyPluginReadRules(installDir, pluginDir);
  const effectivePrompt = contextBlock
    ? `${commandPrompt}\n\n${contextBlock}`
    : commandPrompt;
  const realReviewsDir = fs.realpathSync(reviewsWriteDir);
  const agyBrainDir = homeDir
    ? path.join(homeDir, ".gemini/antigravity-cli/brain")
    : "";
  const agyBrainReadDir = agyBrainDir
    ? fs.existsSync(agyBrainDir)
      ? fs.realpathSync(agyBrainDir)
      : path.resolve(agyBrainDir)
    : "";
  const agyAllowRules = [
    ...AGY_READ_ONLY_MCP_ALLOW_RULES,
    ...agyPluginReadRules,
    ...(agyBrainReadDir ? [`read_file(${agyBrainReadDir})`] : []),
    ...AGY_TURN_COMMAND_ALLOW_RULES,
    ...buildAgyConfirmedShipAllowRules(prompt, priorTurns, mode),
    `write_file(${realReviewsDir})`,
  ];
  if (mode !== "plan") {
    agyAllowRules.push(AGY_PHAB_ALLOW_RULE);
    for (const dir of targetDirs) {
      const realWorkspaceDir = fs.realpathSync(dir);
      agyAllowRules.push(`write_file(${realWorkspaceDir})`);
    }
  }
  const agySettingsPayload = {
    ...(mode !== "manual"
      ? { toolPermission: "proceed-in-sandbox", enableTerminalSandbox: true }
      : {}),
    permissions: { allow: agyAllowRules },
  };
  // Omit `--agent chief` on agy CLI because custom agent mode strips search/shell/subagent tools;
  // `/xtack-god-mode` already activates chief orchestration with full workspace tools.
  // Pass `--sandbox`, `proceed-in-sandbox`, and scoped `--settings` permissions.allow so
  // headless `agy -p` can run workspace/temp inspection commands and save review JSON/edits
  // even when `--mode auto` falls back to default mode.
  args.push("-p", effectivePrompt);
  for (const dir of targetDirs.length > 0 ? targetDirs : [workspaceDir]) {
    args.push("--add-dir", dir);
  }
  args.push(
    "--add-dir",
    reviewsWriteDir,
    "--model",
    targetModel,
    "--mode",
    mode,
    "--sandbox",
    "--settings",
    JSON.stringify(agySettingsPayload),
    "--output-format",
    "stream-json",
    "--print-timeout",
    "0s"
  );
  if (attachDirForCli) {
    args.push("--add-dir", attachDirForCli);
  }
  if (sessionContextFile) {
    args.push("--add-dir", path.dirname(sessionContextFile));
  }
  if (resumeConvId) {
    args.push("--resume", resumeConvId);
  }
  return args;
}

/**
 * Arguments for a `claude -p` turn (stream-json, chief agent, optional hybrid AGY bridge).
 * Writes the per-session `--agents` JSON file into `installDir`.
 * @param {{
 *   commandPrompt: string, contextBlock: string, prompt: string,
 *   preset: Record<string, any>, mode: string, interactive: boolean, targetModel: string,
 *   targetDirs: string[], workspaceDir: string, reviewsWriteDir: string,
 *   attachDirForCli: string | null, sessionContextFile?: string | null,
 *   resumeConvId: string | null, agyBridgeBinary: string | null, installDir: string, pluginDir: string, sessionId: string,
 * }} turn
 * @returns {string[]}
 */
export function buildClaudeTurnArgs({
  commandPrompt,
  contextBlock,
  prompt,
  preset,
  mode,
  interactive,
  targetModel,
  targetDirs,
  workspaceDir,
  reviewsWriteDir,
  attachDirForCli,
  sessionContextFile = null,
  resumeConvId,
  agyBridgeBinary,
  installDir,
  pluginDir,
  sessionId,
}) {
  const args = [];
  const agyPluginReadRules = buildAgyPluginReadRules(installDir, pluginDir);
  const claudePermMode =
    mode === "plan"
      ? "plan"
      : mode === "accept-edits"
      ? "acceptEdits"
      : mode === "manual"
      ? "manual"
      : "auto";
  args.push(
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--agent",
    "chief",
    "--model",
    targetModel,
    "--permission-mode",
    claudePermMode
  );
  if (interactive) {
    args.push("--input-format", "stream-json", "--permission-prompt-tool", "stdio");
  }
  if (pluginDir && fs.existsSync(pluginDir)) {
    args.push("--add-dir", pluginDir);
  }
  for (const dir of targetDirs.slice(1)) {
    args.push("--add-dir", dir);
  }
  args.push("--add-dir", reviewsWriteDir);
  if (attachDirForCli) {
    args.push("--add-dir", attachDirForCli);
  }
  if (sessionContextFile) {
    args.push("--add-dir", path.dirname(sessionContextFile));
  }
  if (pluginDir && fs.existsSync(path.join(pluginDir, ".claude-plugin", "plugin.json"))) {
    args.push("--plugin-dir", pluginDir);
  }
  const claudeAgents = pluginDir ? buildClaudeAgentsJson(pluginDir, preset) : null;
  if (claudeAgents) {
    fs.mkdirSync(installDir, { recursive: true });
    const agentsFile = path.join(installDir, `claude-agents.${sessionId}.json`);
    fs.writeFileSync(agentsFile, JSON.stringify(claudeAgents, null, 2) + "\n", "utf8");
    args.push("--agents", agentsFile);
  }
  const claudeSystemParts = [
    "Respond in the same language as the user's chat message; keep code, comments, ticket-*.md, and PR/Diff descriptions in English.",
    "When delegating with the Agent tool, use bare role names (explorer, investigator, architect, challenger, developer, verifier, reviewer) so each role uses its preset model.",
  ];
  if (agyBridgeBinary) {
    const agyRoleMap = CHAT_ROLES.filter(
      (r) => preset.roleEngines?.[r] === "agy"
    )
      .map((r) => `${r}=${preset.models[r]}`)
      .join(", ");
    const agyModel = pickHybridTurnModel(preset, "agy", prompt);
    const bridgeAllowRules = [
      ...AGY_READ_ONLY_MCP_ALLOW_RULES,
      ...agyPluginReadRules,
      ...(mode !== "plan" ? [AGY_PHAB_ALLOW_RULE] : []),
    ];
    const bridgeSettings = JSON.stringify({ permissions: { allow: bridgeAllowRules } });
    const bridgeAddDirs = [
      ...(targetDirs.length > 0 ? targetDirs : [workspaceDir]),
      ...(sessionContextFile ? [path.dirname(sessionContextFile)] : []),
    ]
      .map((d) => `--add-dir "${d}"`)
      .join(" ");
    const bridgeQuery = sessionContextFile
      ? `First read ${sessionContextFile} for this chat's context. <focused query>`
      : "<focused query>";
    claudeSystemParts.push(
      `Hybrid MCP bridge (${agyRoleMap || `default=${agyModel}`}): if you need live Phabricator (Txxxx/Dxxxx), Grafana (Prometheus/Loki/alerts/dashboards), or GCP/BigQuery data and MCP tools are unavailable in Claude, call "${agyBridgeBinary}" -p "${bridgeQuery}" ${bridgeAddDirs} --model "${agyModel}" --mode auto --settings '${bridgeSettings}' --output-format text via Bash, then continue your analysis or implementation in Claude.`
    );
  }
  if (contextBlock) claudeSystemParts.push(contextBlock);
  args.push("--append-system-prompt", claudeSystemParts.join("\n\n"));
  if (resumeConvId) {
    args.push("--resume", resumeConvId);
  }
  if (!interactive) {
    args.push("--", commandPrompt);
  }
  return args;
}
