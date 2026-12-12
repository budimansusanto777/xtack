// @ts-check
// Tool-call rows, subagent labels, and permission request cards for chat turns.
import { $, escapeHtml, setResultBox } from "./util.js";
import { apiJson } from "./api.js";
import { activeChatPreset, scrollChatToBottom } from "./chat.js";

export function extractAgentMeta(t, preset, parentModel = "") {
  const name = String(t?.name || "");
  if (name !== "Agent" && name !== "invoke_subagent") return null;
  const p = t?.parameters && typeof t.parameters === "object" ? t.parameters : {};
  const firstSub = Array.isArray(p.subagents) ? p.subagents[0] : null;
  const genericTypes = new Set(["self", "research"]);
  const candidateType = String(
    p.subagent_type || p.TypeName || firstSub?.type_name || ""
  ).trim();
  const candidateRole = String(p.Role || firstSub?.role || "").trim();
  const rawRole =
    candidateType && !genericTypes.has(candidateType.toLowerCase())
      ? candidateType
      : candidateRole || candidateType;
  const role = /^[a-z0-9_-]+:[a-z0-9_-]+$/i.test(rawRole)
    ? rawRole.split(":").pop() || rawRole
    : rawRole;
  const explicitModel = String(p.model || p.Model || "").trim();
  const presetModel =
    preset?.engine === "claude" && role && preset?.models?.[role]
      ? preset.models[role]
      : "";
  const model = explicitModel || presetModel || parentModel || preset?.models?.chief || "inherit";
  const desc = String(p.description || p.Prompt || firstSub?.initial_prompt || "")
    .replace(/\s+/g, " ")
    .trim();
  return { role: role || "subagent", model, desc };
}

export function formatToolSummary(tools = [], { running = false, preset = null, parentModel = "" } = {}) {
  const count = tools.length;
  if (count === 0) return "";
  const activePreset = preset || activeChatPreset();
  const agentTags = [];
  for (const t of tools) {
    const meta = extractAgentMeta(t, activePreset, parentModel);
    if (meta) agentTags.push(`${meta.role} (${meta.model})`);
  }
  const agentSuffix =
    agentTags.length > 0 ? ` · ${Array.from(new Set(agentTags)).join(", ")}` : "";
  if (running) {
    const active = [...tools]
      .reverse()
      .find((t) => t.state !== "DONE" && t.state !== "ERROR");
    if (active) {
      const activeMeta = extractAgentMeta(active, activePreset, parentModel);
      const label = activeMeta
        ? `${active.name}: ${activeMeta.role} (${activeMeta.model})`
        : active.name || "tool";
      return `Running: ${label} (${count} step${count === 1 ? "" : "s"})`;
    }
    return `Waiting for model / subagents (${count} step${
      count === 1 ? "" : "s"
    } done)${agentSuffix}`;
  }
  const doneCount = tools.filter((t) => t.state === "DONE").length;
  const errCount = tools.filter((t) => t.state === "ERROR").length;
  const parts = [];
  if (doneCount > 0) parts.push(`${doneCount} done`);
  if (errCount > 0) parts.push(`${errCount} error`);
  const detail = parts.length > 0 ? ` (${parts.join(", ")})` : "";
  return `${count} tool call${count === 1 ? "" : "s"}${detail}${agentSuffix}`;
}

export function buildToolRowsInnerHtml(tools = [], preset = null, parentModel = "") {
  const activePreset = preset || activeChatPreset();
  return tools
    .map((t) => {
      const agentMeta = extractAgentMeta(t, activePreset, parentModel);
      const paramStr = agentMeta
        ? agentMeta.desc
        : t.parameters
        ? JSON.stringify(t.parameters)
        : "";
      const cls =
        t.state === "DONE"
          ? "badge-ok"
          : t.state === "ERROR"
          ? "badge-err"
          : "badge-warn";
      const metaBadges = agentMeta
        ? `<span class="badge badge-neutral">${escapeHtml(
            agentMeta.role
          )}</span><span class="badge badge-neutral mono">${escapeHtml(
            agentMeta.model
          )}</span>`
        : "";
      const errStr = typeof t.error === "string" && t.error.trim() ? t.error.trim() : "";
      return `<div class="chat-tool-row"><div class="chat-tool-head"><div class="badge-group"><span class="mono">${escapeHtml(
        t.name || "tool"
      )}</span>${metaBadges}</div><span class="badge ${cls}">${escapeHtml(
        t.state || "ACTIVE"
      )}</span></div>${
        paramStr
          ? `<pre class="chat-tool-param">${escapeHtml(
              paramStr.length > 220 ? `${paramStr.slice(0, 217)}...` : paramStr
            )}</pre>`
          : ""
      }${
        errStr
          ? `<pre class="chat-tool-param">${escapeHtml(
              errStr.length > 220 ? `${errStr.slice(0, 217)}...` : errStr
            )}</pre>`
          : ""
      }</div>`;
    })
    .join("");
}

export function buildToolRowsHtml(tools = [], preset = null, parentModel = "") {
  if (!Array.isArray(tools) || tools.length === 0) return "";
  return `<details class="chat-tools-drawer"><summary>${escapeHtml(
    formatToolSummary(tools, { running: false, preset, parentModel })
  )}</summary><div class="chat-tool-list">${buildToolRowsInnerHtml(
    tools,
    preset,
    parentModel
  )}</div></details>`;
}

export function renderPermissionCard(sessionId, perm) {
  const listEl = $("live-permissions");
  if (!listEl || !perm?.requestId) return;
  const existing = listEl.querySelector(`[data-perm-id="${CSS.escape(perm.requestId)}"]`);
  if (existing) return;

  // Show the full tool input so the user approves exactly what will run.
  const PERM_PREVIEW_MAX = 20000;
  const fullInput =
    perm.input && Object.keys(perm.input).length > 0
      ? JSON.stringify(perm.input, null, 2)
      : "";
  const inputTruncated = fullInput.length > PERM_PREVIEW_MAX;
  const inputPreview = inputTruncated
    ? `${fullInput.slice(0, PERM_PREVIEW_MAX)}\n… [TRUNCATED: ${
        fullInput.length - PERM_PREVIEW_MAX
      } more characters not shown]`
    : fullInput;

  const card = document.createElement("div");
  card.className = "chat-perm-card";
  card.dataset.permId = perm.requestId;
  card.innerHTML = `
    <div class="chat-perm-head">
      <span>Permission required: <span class="mono">${escapeHtml(perm.toolName || "tool")}</span></span>
      <span class="badge badge-warn" data-perm-status>WAITING</span>
    </div>
    ${perm.reason ? `<p class="chat-perm-reason">${escapeHtml(perm.reason)}</p>` : ""}
    ${
      inputPreview
        ? `${
            inputTruncated
              ? `<p class="chat-perm-reason"><strong>Warning:</strong> tool input truncated for display.</p>`
              : ""
          }<pre class="chat-perm-detail" style="max-height: 320px; overflow: auto;">${escapeHtml(
            inputPreview
          )}</pre>`
        : ""
    }
    <div class="card-actions no-top-margin" data-perm-actions>
      <button type="button" class="btn btn-primary btn-sm" data-perm-allow>Allow</button>
      <button type="button" class="btn btn-secondary btn-sm" data-perm-deny>Deny</button>
    </div>
  `;

  const respond = async (allow) => {
    const btns = card.querySelectorAll("button");
    for (const b of btns) b.disabled = true;
    try {
      await apiJson(
        `/api/chat/sessions/${encodeURIComponent(sessionId)}/permission`,
        {
          method: "POST",
          body: JSON.stringify({ requestId: perm.requestId, allow }),
        }
      );
    } catch (err) {
      for (const b of btns) b.disabled = false;
      setResultBox($("chat-turn-result"), "err", err.message);
    }
  };

  card.querySelector("[data-perm-allow]").addEventListener("click", () => respond(true));
  card.querySelector("[data-perm-deny]").addEventListener("click", () => respond(false));
  listEl.appendChild(card);
  scrollChatToBottom(true);
}

export function markPermissionResolved(requestId, decision) {
  const listEl = $("live-permissions");
  if (!listEl || !requestId) return;
  const card = listEl.querySelector(`[data-perm-id="${CSS.escape(requestId)}"]`);
  if (!card) return;
  const badge = card.querySelector("[data-perm-status]");
  if (badge) {
    badge.textContent = String(decision || "done").toUpperCase();
    badge.className = `badge ${decision === "allow" ? "badge-ok" : "badge-err"}`;
  }
  const actions = card.querySelector("[data-perm-actions]");
  if (actions) actions.remove();
}
