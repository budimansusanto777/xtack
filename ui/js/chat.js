// @ts-check
// Agent Chat tab: preset/header state and turn rendering. Other chat concerns live in
// chat-sessions.js, chat-sse.js, chat-tools.js, chat-attachments.js, and chat-usage.js;
// they are re-exported here so existing imports of "./chat.js" keep working.
import { state } from "./state.js";
import { $, escapeHtml, presetOptionsHtml, renderSafeMarkdown, setResultBox } from "./util.js";
import { formatUsageLine, normalizeUsage, sumSessionUsage } from "./chat-usage.js";
import { buildToolRowsHtml } from "./chat-tools.js";
import { buildAttachmentsHtml } from "./chat-attachments.js";

export { formatUsageLine, normalizeUsage, sumSessionUsage } from "./chat-usage.js";
export {
  buildAttachmentsHtml,
  clearPendingAttachments,
  formatFileSize,
  isImageMime,
  queueChatAttachments,
  renderPendingAttachments,
} from "./chat-attachments.js";
export {
  buildToolRowsHtml,
  buildToolRowsInnerHtml,
  extractAgentMeta,
  formatToolSummary,
  markPermissionResolved,
  renderPermissionCard,
} from "./chat-tools.js";
export {
  attachToLiveTurn,
  consumeChatSse,
  mountLiveTurnCards,
  sendChatTurn,
  setChatBusy,
} from "./chat-sse.js";
export {
  closeSaveSummaryPanel,
  createNewChatSession,
  deleteCurrentChatSession,
  executePruneChats,
  loadChatSessions,
  openChatRenameBar,
  openSaveSummaryPanel,
  refreshPrunePreview,
  renderChatSessionsList,
  saveChatRename,
  saveSummaryToMemory,
  saveSummaryToTicket,
  selectChatSession,
  selectedPruneParams,
  togglePruneBar,
} from "./chat-sessions.js";

export function syncChatPresetOptions() {
  const sel = $("chat-preset-select");
  if (!sel) return;
  const prev = state.currentSession?.presetId || sel.value || state.presets[0]?.id;
  sel.innerHTML = presetOptionsHtml(state.presets);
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
