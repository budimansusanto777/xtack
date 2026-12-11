// @ts-check
import { state } from "./state.js";
import { $, escapeHtml, renderSafeMarkdown, setResultBox } from "./util.js";
import { CSRF_HEADER, apiJson } from "./api.js";
import { getSelectedProjectDirs, syncChatProjectOptions } from "./projects.js";
import { loadWorkspaceMemory } from "./memory.js";

export function syncChatPresetOptions() {
  const sel = $("chat-preset-select");
  if (!sel) return;
  const prev = state.currentSession?.presetId || sel.value || state.presets[0]?.id;
  sel.innerHTML = state.presets
    .map(
      (p) =>
        `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(
          p.engine === "claude" ? "claude" : p.engine === "hybrid" ? "hybrid" : "agy"
        )})</option>`
    )
    .join("");
  if (prev && state.presets.some((p) => p.id === prev)) {
    sel.value = prev;
  }
  renderChatHeader();
}

export function activeChatPreset() {
  const id = $("chat-preset-select")?.value || state.currentSession?.presetId;
  return state.presets.find((p) => p.id === id) || state.presets[0] || null;
}

export function renderChatHeader() {
  const sess = state.currentSession;
  if (!sess) {
    $("chat-empty-panel").hidden = false;
    $("chat-detail").hidden = true;
    return;
  }
  $("chat-empty-panel").hidden = true;
  $("chat-detail").hidden = false;

  const preset = activeChatPreset();
  const model = preset?.models?.chief || "-";
  const dirs =
    Array.isArray(sess.workspaceDirs) && sess.workspaceDirs.length > 0
      ? sess.workspaceDirs
      : [sess.workspaceDir].filter(Boolean);
  const workspaceSummary =
    dirs.length > 1
      ? `${dirs
          .map((d) => state.projects.find((p) => p.path === d)?.name || d.split("/").filter(Boolean).pop() || d)
          .join(", ")}`
      : dirs[0] || "";
  $("chat-title").textContent = sess.title || "New Chat";
  $("chat-meta").textContent = `${workspaceSummary}${
    sess.externalConvId ? ` | Conv ${sess.externalConvId.slice(0, 8)}` : ""
  }`;
  $("chat-engine-badge").textContent =
    preset?.engine === "claude"
      ? "CLAUDE CLI"
      : preset?.engine === "hybrid"
      ? "HYBRID"
      : "AGY CLI";
  const agyModelPreview =
    preset?.engine === "hybrid"
      ? preset.models?.investigator || preset.models?.reviewer || "agy"
      : "";
  $("chat-model-badge").textContent =
    preset?.engine === "hybrid"
      ? `${model} + ${agyModelPreview}`
      : model;
  syncChatModeControl(preset);
  updateChatRuntimeBanner(preset);
  const usageEl = $("chat-usage-total");
  const totals = sumSessionUsage(sess.turns || []);
  const totalLine = formatUsageLine(totals);
  if (usageEl) {
    usageEl.textContent = totalLine || "No token usage recorded yet";
  }
  const pillLabel = $("chat-info-pill-label");
  if (pillLabel) {
    const engShort =
      preset?.engine === "claude"
        ? "CLAUDE"
        : preset?.engine === "hybrid"
        ? "HYBRID"
        : "AGY";
    const fmtK = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
    const usageShort =
      totals.input || totals.output
        ? ` · ${fmtK(totals.input || 0)}/${fmtK(totals.output || 0)}`
        : "";
    pillLabel.textContent = `${engShort}${usageShort}`;
  }
}

export function syncChatModeControl(preset) {
  const sel = $("chat-mode-select");
  if (!sel) return;
  const active = preset || activeChatPreset();
  if (!active || active.engine === "agy") {
    sel.value = "auto";
    sel.disabled = true;
    sel.title = "Antigravity CLI runs in Auto mode.";
  } else if (active.engine === "hybrid") {
    sel.disabled = false;
    sel.title =
      "Permission mode for Claude turns (Antigravity MCP turns run in Auto mode).";
  } else {
    sel.disabled = false;
    sel.title = "Select permission mode for Claude Code CLI.";
  }
}

export function updateChatRuntimeBanner(preset) {
  const banner = $("chat-banner");
  if (!banner) return;
  const active = preset || activeChatPreset();
  if (!active) return;

  if (active.engine === "claude" || active.engine === "hybrid") {
    const c = state.cliCatalog.claude || {};
    const a = state.cliCatalog.agy || {};
    if (!c.installed) {
      banner.dataset.kind = "runtime-warn";
      setResultBox(banner, "err", "Claude CLI was not found in PATH or ~/.local/bin.");
      return;
    }
    if (!c.loggedIn) {
      banner.dataset.kind = "runtime-warn";
      setResultBox(
        banner,
        "info",
        "Claude Code CLI is not logged in. Run 'claude auth login' in Terminal, or switch Preset to Antigravity Claude Tier."
      );
      return;
    }
    if (active.engine === "hybrid" && a.error && !a.installed) {
      banner.dataset.kind = "runtime-warn";
      setResultBox(
        banner,
        "err",
        `Hybrid preset needs agy CLI for MCP turns: ${a.error}`
      );
      return;
    }
  } else if (active.engine === "agy") {
    const a = state.cliCatalog.agy || {};
    if (a.error && !a.installed) {
      banner.dataset.kind = "runtime-warn";
      setResultBox(banner, "err", a.error);
      return;
    }
  }

  if (banner.dataset.kind === "runtime-warn") {
    delete banner.dataset.kind;
    banner.hidden = true;
  }
}

export async function loadChatSessions() {
  const data = await apiJson("/api/chat/sessions");
  state.chatSessions = data.sessions || [];
  renderChatSessionsList();
  if (state.chatSessions.length > 0 && !state.currentSession) {
    await selectChatSession(state.chatSessions[0].id);
  } else if (state.chatSessions.length === 0) {
    state.currentSession = null;
    renderChatHeader();
  }
}

export function renderChatSessionsList() {
  const list = $("chat-sessions-list");
  $("nav-chat-badge").textContent = String(state.chatSessions.length);
  if (state.chatSessions.length === 0) {
    list.innerHTML = `<p class="state-msg pad-msg">No saved sessions yet.</p>`;
    return;
  }
  list.innerHTML = "";
  for (const s of state.chatSessions) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "role-item";
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", String(state.currentSession?.id === s.id));
    const p = state.presets.find((x) => x.id === s.presetId);
    const dirs =
      Array.isArray(s.workspaceDirs) && s.workspaceDirs.length > 0
        ? s.workspaceDirs
        : [s.workspaceDir].filter(Boolean);
    const firstDir = dirs[0] || "";
    const proj = state.projects.find((x) => x.path === firstDir);
    const baseName =
      proj?.name ||
      String(firstDir)
        .split("/")
        .filter(Boolean)
        .pop() ||
      "workspace";
    const projLabel = dirs.length > 1 ? `${baseName} +${dirs.length - 1}` : baseName;
    const badgeText = s.running
      ? "LIVE"
      : `${Math.floor((s.turnCount || 0) / 2)}t`;
    const badgeCls = s.running ? "badge-warn" : "badge-neutral";
    btn.innerHTML = `<div class="list-row-main"><div class="list-row-title">${escapeHtml(
      s.title
    )}</div><div class="list-row-sub">${escapeHtml(
      `${projLabel} · ${p?.name || s.presetId}`
    )}</div></div><span class="badge ${badgeCls} num">${badgeText}</span>`;
    btn.addEventListener("click", () => selectChatSession(s.id));
    list.appendChild(btn);
  }
}

export async function selectChatSession(id) {
  // Re-rendering the session that is streaming would remove its live turn cards.
  if (state.chatAbort && state.currentSession?.id === id) return;
  if (state.currentSession?.id !== id) {
    clearPendingAttachments();
  }
  if (state.chatAbort && state.currentSession?.id !== id) {
    state.chatAbort.abort();
    state.chatAbort = null;
    setChatBusy(false);
  }
  $("chat-banner").hidden = true;
  $("chat-rename-bar").hidden = true;
  if ($("chat-delete-confirm")) $("chat-delete-confirm").hidden = true;
  if ($("chat-info-popover")) $("chat-info-popover").hidden = true;
  if ($("chat-more-menu")) $("chat-more-menu").hidden = true;
  const sess = await apiJson(`/api/chat/sessions/${encodeURIComponent(id)}`);
  state.currentSession = sess;
  $("chat-mode-select").value = sess.mode || "auto";
  syncChatProjectOptions();
  syncChatPresetOptions();
  renderChatSessionsList();
  renderChatHeader();
  renderChatTurns();
  if (sess.running && !state.chatStreaming) {
    attachToLiveTurn(sess);
  }
}

export async function createNewChatSession() {
  $("chat-banner").hidden = true;
  const selectedDirs = getSelectedProjectDirs();
  const workspaceDir =
    selectedDirs[0] ||
    state.projects[0]?.path ||
    state.status?.defaultWorkspaceDir ||
    "";
  const workspaceDirs = selectedDirs.length > 0 ? selectedDirs : workspaceDir ? [workspaceDir] : [];
  const presetId = $("chat-preset-select")?.value || state.presets[0]?.id;
  const created = await apiJson("/api/chat/sessions", {
    method: "POST",
    body: JSON.stringify({
      workspaceDir,
      workspaceDirs,
      presetId,
      role: "chief",
      mode: $("chat-mode-select")?.value || "auto",
    }),
  });
  await loadChatSessions();
  await selectChatSession(created.id);
  $("chat-prompt")?.focus();
}

export function openChatRenameBar() {
  if (!state.currentSession) return;
  const bar = $("chat-rename-bar");
  const input = $("chat-rename-input");
  input.value = state.currentSession.title || "";
  bar.hidden = false;
  input.focus();
  input.select();
}

export async function saveChatRename() {
  if (!state.currentSession) return;
  const title = $("chat-rename-input").value.trim();
  if (!title) return;
  try {
    const updated = await apiJson(
      `/api/chat/sessions/${encodeURIComponent(state.currentSession.id)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ title }),
      }
    );
    state.currentSession.title = updated.title;
    state.chatSessions = state.chatSessions.map((s) =>
      s.id === updated.id ? { ...s, title: updated.title } : s
    );
    $("chat-rename-bar").hidden = true;
    renderChatHeader();
    renderChatSessionsList();
  } catch (err) {
    setResultBox($("chat-banner"), "err", err.message);
  }
}

export async function deleteCurrentChatSession() {
  if (!state.currentSession) return;
  const id = state.currentSession.id;
  await apiJson(`/api/chat/sessions/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  state.currentSession = null;
  await loadChatSessions();
  renderChatTurns();
}

export function selectedPruneParams() {
  const val = $("chat-prune-rule")?.value || "older_14";
  if (val === "empty") return { mode: "empty", olderThanDays: 0 };
  const days = Number(val.replace("older_", "")) || 14;
  return { mode: "older_than", olderThanDays: days };
}

export async function togglePruneBar() {
  const bar = $("chat-prune-bar");
  bar.hidden = !bar.hidden;
  if (!bar.hidden) {
    await refreshPrunePreview();
  }
}

export async function refreshPrunePreview() {
  const preview = $("chat-prune-preview");
  const confirmBtn = $("btn-confirm-prune-chats");
  const params = selectedPruneParams();
  preview.textContent = "Checking matching sessions...";
  confirmBtn.disabled = true;
  try {
    const qs = new URLSearchParams({
      mode: params.mode,
      olderThanDays: String(params.olderThanDays),
    });
    const res = await apiJson(`/api/chat/sessions/prune?${qs.toString()}`);
    if (res.count === 0) {
      preview.textContent = "No matching sessions found.";
      confirmBtn.disabled = true;
    } else {
      preview.textContent = `${res.count} session(s) matched (plus linked agy CLI DBs).`;
      confirmBtn.disabled = false;
    }
  } catch (err) {
    preview.textContent = err.message;
  }
}

export async function executePruneChats() {
  const params = selectedPruneParams();
  const confirmBtn = $("btn-confirm-prune-chats");
  confirmBtn.disabled = true;
  try {
    const res = await apiJson("/api/chat/sessions/prune", {
      method: "POST",
      body: JSON.stringify({ ...params, dryRun: false, cleanCli: true }),
    });
    if (
      state.currentSession &&
      Array.isArray(res.deletedIds) &&
      res.deletedIds.includes(state.currentSession.id)
    ) {
      state.currentSession = null;
    }
    $("chat-prune-bar").hidden = true;
    await loadChatSessions();
    renderChatHeader();
    renderChatTurns();
    setResultBox(
      $("chat-banner"),
      "ok",
      `Deleted ${res.deletedCount} outdated session(s)` +
        (res.cliCleanedCount ? ` and cleaned ${res.cliCleanedCount} agy CLI DB(s).` : ".")
    );
  } catch (err) {
    setResultBox($("chat-banner"), "err", err.message);
  } finally {
    confirmBtn.disabled = false;
  }
}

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

export function isNearChatBottom(el) {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 90;
}

export function scrollChatToBottom(force = false, container = $("chat-messages")) {
  const el = container;
  if (!el) return;
  if (force || isNearChatBottom(el)) {
    el.scrollTop = el.scrollHeight;
  }
}

export function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function isImageMime(mimeType, name = "") {
  if (/^image\/(png|jpeg|jpg|gif|webp)$/i.test(String(mimeType || ""))) return true;
  return /\.(png|jpe?g|gif|webp)$/i.test(String(name || ""));
}

export function queueChatAttachments(files) {
  for (const file of files) {
    if (!file) continue;
    const isImg = isImageMime(file.type, file.name);
    state.pendingAttachments.push({
      localId: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      file,
      name: file.name || (isImg ? "pasted-image.png" : "attachment"),
      size: file.size || 0,
      mimeType: file.type || "application/octet-stream",
      previewUrl: isImg ? URL.createObjectURL(file) : null,
    });
  }
  renderPendingAttachments();
}

export function clearPendingAttachments() {
  for (const item of state.pendingAttachments) {
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  }
  state.pendingAttachments = [];
  renderPendingAttachments();
}

export function renderPendingAttachments() {
  const tray = $("chat-attachments-tray");
  if (!tray) return;
  if (state.pendingAttachments.length === 0) {
    tray.hidden = true;
    tray.innerHTML = "";
    return;
  }
  tray.hidden = false;
  tray.innerHTML = state.pendingAttachments
    .map((item) => {
      const thumb = item.previewUrl
        ? `<img class="chat-att-thumb" src="${escapeHtml(item.previewUrl)}" alt="" />`
        : `<span class="chat-att-icon" aria-hidden="true">FILE</span>`;
      return `
        <span class="chat-att-chip">
          ${thumb}
          <span class="chat-att-meta">
            <span class="chat-att-name">${escapeHtml(item.name)}</span>
            <span class="chat-att-size">${escapeHtml(formatFileSize(item.size))}</span>
          </span>
          <button type="button" class="chat-att-remove" data-att-id="${escapeHtml(item.localId)}" aria-label="Remove ${escapeHtml(item.name)}">&times;</button>
        </span>
      `;
    })
    .join("");

  for (const btn of tray.querySelectorAll(".chat-att-remove")) {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.attId;
      const idx = state.pendingAttachments.findIndex((x) => x.localId === targetId);
      if (idx >= 0) {
        const [removed] = state.pendingAttachments.splice(idx, 1);
        if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
        renderPendingAttachments();
      }
    });
  }
}

export function buildAttachmentsHtml(attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) return "";
  return `<div class="chat-turn-attachments">${attachments
    .map((att) => {
      const url = att.url || "";
      const isImg = isImageMime(att.mimeType, att.name) && url;
      if (isImg) {
        return `<a class="chat-turn-att-img-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(att.name)}"><img class="chat-turn-att-img" src="${escapeHtml(url)}" alt="${escapeHtml(att.name)}" /></a>`;
      }
      const label = `${att.name || "file"}${att.size ? ` (${formatFileSize(att.size)})` : ""}`;
      return url
        ? `<a class="chat-turn-att-file" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
        : `<span class="chat-turn-att-file">${escapeHtml(label)}</span>`;
    })
    .join("")}</div>`;
}

export function renderChatTurns(
  container = $("chat-messages"),
  sess = state.currentSession,
  { includeUserTurns = true } = {}
) {
  if (!container) return;
  if (!sess) {
    container.innerHTML = "";
    return;
  }
  const turns = sess.turns || [];
  if (turns.length === 0) {
    container.innerHTML = `<p class="state-msg">No messages yet. Describe your task (e.g. review PR D12345 or fix T12345) and Chief (/xtack-god-mode) will route it automatically.</p>`;
    return;
  }
  container.innerHTML = turns
    .map((t, idx) => {
      const isUser = t.who === "user";
      if (isUser && !includeUserTurns) return "";
      const engineTag = t.engine === "agy" ? "AGY" : t.engine === "claude" ? "Claude" : "";
      const badgeText = isUser
        ? "YOU"
        : `${t.presetName || t.engine}${engineTag ? ` · ${engineTag}` : ""} · ${t.model}`;
      const badgeCls = isUser
        ? "badge-neutral"
        : t.status === "ERROR"
        ? "badge-err"
        : t.status === "STOPPED"
        ? "badge-warn"
        : "badge-ok";
      const turnCls = isUser ? "is-user-turn" : "is-assistant-turn";
      const bodyHtml = isUser
        ? escapeHtml(t.text || "")
        : renderSafeMarkdown(t.text || "");
      const copyBtn = isUser
        ? ""
        : `<button type="button" class="btn btn-secondary btn-sm btn-copy-turn" data-turn-idx="${idx}">Copy</button>`;
      const usageLine = isUser ? "" : formatUsageLine(normalizeUsage(t.usage));
      const usageHtml = usageLine
        ? `<p style="font-size:13px;color:var(--text-secondary);margin:2px 0 0;">${escapeHtml(
            usageLine
          )}</p>`
        : "";
      return `
        <article class="chat-turn ${turnCls}">
          <div class="chat-turn-head">
            <span class="chat-turn-who">${isUser ? "You" : t.role === "investigator" ? "Investigator" : "Chief"}</span>
            <div class="badge-group">
              <span class="badge ${badgeCls}">${escapeHtml(badgeText)}</span>
              ${copyBtn}
            </div>
          </div>
          ${buildToolRowsHtml(
            t.tools,
            state.presets.find((x) => x.id === t.presetId) || activeChatPreset(),
            t.model || ""
          )}
          ${isUser ? buildAttachmentsHtml(t.attachments) : ""}
          <div class="chat-turn-body ${isUser ? "is-user" : "chat-markdown"}">${bodyHtml}</div>
          ${usageHtml}
        </article>
      `;
    })
    .join("");

  for (const btn of container.querySelectorAll(".btn-copy-turn")) {
    btn.addEventListener("click", async () => {
      const idx = Number(btn.dataset.turnIdx);
      const text = turns[idx]?.text || "";
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = "Copied";
        setTimeout(() => {
          btn.textContent = orig;
        }, 1400);
      } catch {
        // Ignore clipboard denial in non-secure contexts.
      }
    });
  }
  scrollChatToBottom(true);
}

let liveTimerHandle = null;
let liveStartedAt = 0;

function formatElapsed(ms) {
  const secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

function stopLiveElapsedTimer() {
  if (liveTimerHandle) {
    clearInterval(liveTimerHandle);
    liveTimerHandle = null;
  }
}

function startLiveElapsedTimer(startedAtMs) {
  stopLiveElapsedTimer();
  liveStartedAt = Number(startedAtMs) || Date.now();
  const tick = () => {
    const el = $("live-elapsed-badge");
    if (!el) return;
    el.textContent = formatElapsed(Date.now() - liveStartedAt);
  };
  tick();
  liveTimerHandle = setInterval(tick, 1000);
}

export function setChatBusy(busy) {
  state.chatStreaming = busy;
  if (!busy) stopLiveElapsedTimer();
  $("btn-send-chat").disabled = busy;
  if ($("btn-attach-chat")) $("btn-attach-chat").disabled = busy;
  $("btn-stop-chat").hidden = !busy;
}

export function mountLiveTurnCards(
  container,
  { prompt, attachments = [], presetName, modelLabel, startedAt = Date.now(), roleLabel = "Chief", showUserTurn = true }
) {
  const userEl = document.createElement("article");
  userEl.className = "chat-turn is-user-turn";
  userEl.innerHTML = `<div class="chat-turn-head"><span class="chat-turn-who">You</span><span class="badge badge-neutral">YOU</span></div>${buildAttachmentsHtml(
    attachments
  )}<div class="chat-turn-body is-user">${escapeHtml(prompt)}</div>`;

  const liveEl = document.createElement("article");
  liveEl.className = "chat-turn is-assistant-turn";
  liveEl.innerHTML = `
    <div class="chat-turn-head">
      <span class="chat-turn-who">${escapeHtml(roleLabel)}</span>
      <div class="badge-group">
        <span class="badge badge-warn" id="live-model-badge">${escapeHtml(
          `${presetName || "Running"} · ${modelLabel || ""}`
        )}</span>
        <span class="badge badge-neutral num" id="live-elapsed-badge">0s</span>
      </div>
    </div>
    <details class="chat-tools-drawer" id="live-tools-drawer" hidden>
      <summary id="live-tools-summary">Running...</summary>
      <div class="chat-tool-list" id="live-tools"></div>
    </details>
    <div class="chat-perm-list" id="live-permissions"></div>
    <div class="chat-turn-body chat-markdown" id="live-body">Running turn...</div>
  `;
  if (showUserTurn) {
    container.append(userEl, liveEl);
  } else {
    container.append(liveEl);
  }
  startLiveElapsedTimer(startedAt);
  scrollChatToBottom(true, container);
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

export async function consumeChatSse(
  res,
  { sessionId, container, resultBox, preset, initialModel, onDone = null }
) {
  const liveTools = new Map();
  let liveText = "";
  let liveModel = initialModel || preset?.models?.chief || "";
  let presetName = preset?.name || "Running";

  const syncLiveToolsUi = () => {
    const toolsArr = Array.from(liveTools.values());
    const drawer = $("live-tools-drawer");
    if (drawer) drawer.hidden = toolsArr.length === 0;
    const summary = $("live-tools-summary");
    if (summary) {
      summary.textContent = formatToolSummary(toolsArr, {
        running: true,
        preset,
        parentModel: liveModel,
      });
    }
    const listEl = $("live-tools");
    if (listEl) listEl.innerHTML = buildToolRowsInnerHtml(toolsArr, preset, liveModel);
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const handleSseBlock = (block) => {
    let evName = "message";
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) evName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    let payload;
    try {
      payload = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }

    if (evName === "snapshot") {
      presetName = payload.presetName || presetName;
      liveModel = payload.model || liveModel;
      mountLiveTurnCards(container, {
        prompt: payload.prompt || "",
        attachments: payload.attachments || [],
        presetName,
        modelLabel: liveModel,
        startedAt: payload.startedAt || Date.now(),
      });
      if (Array.isArray(payload.tools)) {
        for (const t of payload.tools) liveTools.set(t.stepIndex, t);
        syncLiveToolsUi();
      }
      if (Array.isArray(payload.pendingPermissions)) {
        for (const perm of payload.pendingPermissions) {
          renderPermissionCard(sessionId, perm);
        }
      }
      if (payload.text) {
        liveText = payload.text;
        const liveBody = $("live-body");
        if (liveBody) liveBody.innerHTML = renderSafeMarkdown(liveText);
        scrollChatToBottom(true, container);
      }
    } else if (evName === "turn_start") {
      if (payload.model) liveModel = payload.model;
      if (payload.startedAt) startLiveElapsedTimer(payload.startedAt);
      const engTag = payload.engine === "agy" ? "AGY" : payload.engine === "claude" ? "Claude" : "";
      const badge = $("live-model-badge");
      if (badge) {
        badge.textContent = `${presetName}${engTag ? ` · ${engTag}` : ""} · ${liveModel}`;
      }
    } else if (evName === "permission_request") {
      renderPermissionCard(sessionId, payload);
    } else if (evName === "permission_resolved") {
      markPermissionResolved(payload.requestId, payload.decision);
    } else if (evName === "init" && payload.model) {
      liveModel = payload.model;
      const badge = $("live-model-badge");
      if (badge) badge.textContent = `${presetName} · ${liveModel}`;
      if (liveTools.size > 0) syncLiveToolsUi();
    } else if (evName === "delta" && payload.text) {
      const shouldScroll = isNearChatBottom(container);
      liveText += payload.text;
      const liveBody = $("live-body");
      if (liveBody) liveBody.innerHTML = renderSafeMarkdown(liveText);
      if (shouldScroll) scrollChatToBottom(true, container);
    } else if (evName === "tool") {
      const shouldScroll = isNearChatBottom(container);
      liveTools.set(payload.stepIndex, payload);
      syncLiveToolsUi();
      if (shouldScroll) scrollChatToBottom(true, container);
    } else if (evName === "error") {
      setResultBox(resultBox, "err", payload.error || "CLI turn error.");
    } else if (evName === "done" && payload.session) {
      // Only this stream's own session, while it is still the one open in the Chat
      // tab, may replace currentSession (post-deploy runs stream other sessions).
      const isOpenSession =
        payload.session.id === sessionId && state.currentSession?.id === sessionId;
      if (isOpenSession) state.currentSession = payload.session;
      state.chatSessions = state.chatSessions.map((s) =>
        s.id === payload.session.id
          ? {
              ...s,
              title: payload.session.title,
              presetId: payload.session.presetId,
              externalConvId: payload.session.externalConvId,
              updatedAt: payload.session.updatedAt,
              turnCount: (payload.session.turns || []).length,
              running: false,
            }
          : s
      );
      renderChatSessionsList();
      if (isOpenSession) {
        renderChatHeader();
        renderChatTurns();
      }
      if (typeof onDone === "function") onDone(payload.session);
      loadWorkspaceMemory().catch(() => {});
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) handleSseBlock(block);
  }
  if (buffer.trim()) handleSseBlock(buffer);
}

export async function attachToLiveTurn(sess) {
  if (state.chatStreaming) return;
  const container = $("chat-messages");
  const resultBox = $("chat-turn-result");
  const preset =
    state.presets.find((p) => p.id === sess.presetId) || activeChatPreset();
  if ((sess.turns || []).length === 0) {
    container.innerHTML = "";
  }
  const abortCtrl = new AbortController();
  state.chatAbort = abortCtrl;
  setChatBusy(true);
  try {
    const res = await fetch(
      `/api/chat/sessions/${encodeURIComponent(sess.id)}/stream`,
      { signal: abortCtrl.signal }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await consumeChatSse(res, {
      sessionId: sess.id,
      container,
      resultBox,
      preset,
      initialModel: preset?.models?.chief || "",
    });
  } catch (err) {
    if (err.name !== "AbortError") {
      setResultBox(resultBox, "err", err.message);
    }
  } finally {
    state.chatAbort = null;
    setChatBusy(false);
  }
}

export async function sendChatTurn() {
  if (state.chatStreaming) return;
  const promptEl = $("chat-prompt");
  const rawPrompt = promptEl.value.trim();
  const pending = [...state.pendingAttachments];
  if (!rawPrompt && pending.length === 0) return;
  const prompt = rawPrompt || "Please inspect the attached file(s).";
  const resultBox = $("chat-turn-result");
  resultBox.hidden = true;
  setChatBusy(true);

  // Take the draft out of the composer. It is put back if the turn fails before
  // the server starts streaming, so a failed send never loses the prompt or files.
  promptEl.value = "";
  state.pendingAttachments = [];
  renderPendingAttachments();

  let sess = state.currentSession;
  let streamStarted = false;
  let reloadSession = false;
  try {
    if (!sess) {
      await createNewChatSession();
      sess = state.currentSession;
      if (!sess) throw new Error("Could not open a new chat session.");
    }
    const preset = activeChatPreset();
    const mode = $("chat-mode-select").value;
    const selectedDirs = getSelectedProjectDirs();
    const selectedWorkspaceDir = selectedDirs[0] || sess.workspaceDir || "";
    const selectedWorkspaceDirs =
      selectedDirs.length > 0
        ? selectedDirs
        : selectedWorkspaceDir
        ? [selectedWorkspaceDir]
        : [];

    // Set only after session creation: selecting a new session aborts state.chatAbort.
    const abortCtrl = new AbortController();
    state.chatAbort = abortCtrl;

    const uploadedAttachments = [];
    for (const item of pending) {
      const uploadRes = await fetch(
        `/api/chat/sessions/${encodeURIComponent(sess.id)}/attachments?name=${encodeURIComponent(
          item.name
        )}`,
        {
          method: "POST",
          headers: {
            "Content-Type": item.mimeType || "application/octet-stream",
            ...CSRF_HEADER,
          },
          signal: abortCtrl.signal,
          body: item.file,
        }
      );
      if (!uploadRes.ok) {
        const errData = await uploadRes.json().catch(() => ({}));
        throw new Error(errData.error || `Upload failed for ${item.name} (HTTP ${uploadRes.status})`);
      }
      uploadedAttachments.push(await uploadRes.json());
    }

    const container = $("chat-messages");
    if ((sess.turns || []).length === 0) {
      container.innerHTML = "";
    }

    mountLiveTurnCards(container, {
      prompt,
      attachments: uploadedAttachments,
      presetName: preset?.name || "Running",
      modelLabel: preset?.models?.chief || "",
    });

    const res = await fetch(
      `/api/chat/sessions/${encodeURIComponent(sess.id)}/turn`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...CSRF_HEADER },
        signal: abortCtrl.signal,
        body: JSON.stringify({
          prompt,
          attachments: uploadedAttachments,
          presetId: preset?.id,
          role: "chief",
          mode,
          workspaceDir: selectedWorkspaceDir,
          workspaceDirs: selectedWorkspaceDirs,
        }),
      }
    );

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${res.status}`);
    }

    streamStarted = true;
    for (const item of pending) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }

    await consumeChatSse(res, {
      sessionId: sess.id,
      container,
      resultBox,
      preset,
      initialModel: preset?.models?.chief || "",
    });
  } catch (err) {
    const aborted = err.name === "AbortError";
    if (!streamStarted) {
      if (!promptEl.value.trim()) promptEl.value = rawPrompt;
      state.pendingAttachments = [...pending, ...state.pendingAttachments];
      renderPendingAttachments();
    }
    // Without a session the composer panel is hidden, so report on the banner.
    setResultBox(
      sess ? resultBox : $("chat-banner"),
      aborted ? "info" : "err",
      aborted ? "Turn stopped." : err.message
    );
    // Reload to drop the live turn cards, except when the user stopped a running stream.
    reloadSession = Boolean(sess) && (!aborted || !streamStarted);
  } finally {
    state.chatAbort = null;
    setChatBusy(false);
  }
  if (reloadSession) {
    await selectChatSession(sess.id).catch(() => {});
  }
}

const SUMMARY_MAX_CHARS = 1000;

export function openSaveSummaryPanel() {
  const sess = state.currentSession;
  const panel = $("chat-summary-panel");
  if (!sess || !panel) return;
  const resultBox = $("chat-summary-result");
  if (resultBox) resultBox.hidden = true;
  const lastAssistant = [...(sess.turns || [])].reverse().find((t) => t.who === "assistant");
  $("chat-summary-text").value = (lastAssistant?.text || "").trim().slice(0, SUMMARY_MAX_CHARS);
  const ticketBtn = $("btn-summary-save-ticket");
  if (ticketBtn) ticketBtn.hidden = !state.selectedTicket;
  panel.hidden = false;
  $("chat-summary-text").focus();
}

export function closeSaveSummaryPanel() {
  const panel = $("chat-summary-panel");
  if (panel) panel.hidden = true;
}

export async function saveSummaryToMemory() {
  const sess = state.currentSession;
  const text = $("chat-summary-text")?.value.trim();
  if (!sess || !text) return;
  const resultBox = $("chat-summary-result");
  try {
    await apiJson("/api/memory/note", {
      method: "POST",
      body: JSON.stringify({
        workspaceDir: sess.workspaceDir,
        section: "recaps",
        text: `${sess.title}: ${text}`,
      }),
    });
    setResultBox(resultBox, "ok", "Saved to workspace memory.");
    loadWorkspaceMemory().catch(() => {});
  } catch (err) {
    setResultBox(resultBox, "err", err.message);
  }
}

export async function saveSummaryToTicket() {
  const sess = state.currentSession;
  const text = $("chat-summary-text")?.value.trim();
  if (!sess || !text || !state.selectedTicket) return;
  const resultBox = $("chat-summary-result");
  const dir = sess.workspaceDir || state.projectsRoot;
  try {
    await apiJson("/api/chat/tickets/append-summary", {
      method: "POST",
      body: JSON.stringify({
        dir,
        name: state.selectedTicket,
        title: sess.title,
        text,
      }),
    });
    setResultBox(resultBox, "ok", `Appended to ${state.selectedTicket}.`);
  } catch (err) {
    setResultBox(resultBox, "err", err.message);
  }
}
