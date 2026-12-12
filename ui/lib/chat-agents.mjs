// @ts-check
// Build the Claude Code `--agents` JSON from the plugin's agents/<role>.md contracts, and the
// matching Agent-tool routing rule for chief.
import fs from "node:fs";
import path from "node:path";
import { CHAT_ROLES, HYBRID_DEFAULT_ROLE_ENGINES } from "./chat-presets.mjs";
import { pickHybridTurnModel } from "./chat-routing.mjs";

/** `model` values the Claude Code Agent tool accepts (it rejects full IDs, `default`, `best`, and agy models). */
const AGENT_TOOL_MODEL_ALIASES = new Set(["sonnet", "opus", "haiku", "fable"]);

/**
 * Claude model for one role: the preset model, or a Claude fallback when a hybrid preset
 * assigns the role to agy (Claude cannot run agy model IDs).
 * @param {Record<string, any>} preset
 * @param {string} role
 */
export function claudeRoleModel(preset, role) {
  const isAgyRoleInHybrid =
    preset?.engine === "hybrid" &&
    (preset.roleEngines?.[role] || HYBRID_DEFAULT_ROLE_ENGINES[role]) === "agy";
  return isAgyRoleInHybrid ? pickHybridTurnModel(preset, "claude", "") : preset?.models?.[role];
}

/**
 * Routing rule telling chief which `model` to pass to the Agent tool per role. Roles whose
 * model the Agent tool would reject get no `model` argument; `--agents` already sets it.
 * @param {Record<string, any>} preset
 */
export function buildClaudeRoutingRule(preset) {
  const pairs = CHAT_ROLES.filter((r) => r !== "chief")
    .map((role) => [role, claudeRoleModel(preset, role)])
    .filter(([, model]) => AGENT_TOOL_MODEL_ALIASES.has(model));
  if (pairs.length === 0) {
    return `[xtack routing rule: when delegating via the Agent tool, do not pass a "model" argument; each role's model is already set in --agents.]`;
  }
  const list = pairs.map(([role, model]) => `${role}: "${model}"`).join(", ");
  return `[xtack routing rule: when delegating via the Agent tool, pass the matching "model" argument for that role (${list}). For any role not listed, omit "model"; its model is already set in --agents. Never pass an agy model ID to the Agent tool.]`;
}

export function buildClaudeAgentsJson(pluginDir, preset) {
  const agentsDir = path.join(pluginDir, "agents");
  if (!fs.existsSync(agentsDir)) return null;
  const result = {};
  for (const role of CHAT_ROLES) {
    const fp = path.join(agentsDir, `${role}.md`);
    if (!fs.existsSync(fp)) continue;
    const raw = fs.readFileSync(fp, "utf8");
    let description = `xtack ${role} specialist`;
    let body = raw.trim();
    const toolFields = {};
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (fm) {
      const descLine = fm[1].match(/^description:\s*(.+)$/m);
      if (descLine) description = descLine[1].trim().replace(/^["']|["']$/g, "");
      // Carry tool restrictions (e.g. read-only roles) into the --agents JSON.
      for (const key of ["tools", "disallowedTools"]) {
        const line = fm[1].match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
        const list = line
          ? line[1].replace(/[[\]"']/g, "").split(",").map((t) => t.trim()).filter(Boolean)
          : [];
        if (list.length > 0) toolFields[key] = list;
      }
      body = fm[2].trim();
    }
    // Claude --agents only accepts Claude model IDs/aliases; fall back for AGY-assigned roles.
    const model = claudeRoleModel(preset, role);
    result[role] = {
      description,
      prompt: body,
      ...toolFields,
      ...(model && model !== "default" ? { model } : {}),
    };
  }
  return Object.keys(result).length > 0 ? result : null;
}
