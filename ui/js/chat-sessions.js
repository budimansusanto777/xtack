// @ts-check
// Chat session list, selection, creation, rename/delete/prune, and summary saving.
import { state } from "./state.js";
import { $, escapeHtml, renderSelectableList, setResultBox } from "./util.js";
import { apiJson } from "./api.js";
import { getSelectedProjectDirs, syncChatProjectOptions } from "./projects.js";
import { loadWorkspaceMemory } from "./memory.js";
import { renderChatHeader, renderChatTurns, syncChatPresetOptions } from "./chat.js";
import { clearPendingAttachments } from "./chat-attachments.js";
import { attachToLiveTurn, setChatBusy } from "./chat-sse.js";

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
  renderSelectableList(list, state.chatSessions, {
    isSelected: (s) => state.currentSession?.id === s.id,
    html: (s) => {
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
      return `<div class="list-row-main"><div class="list-row-title">${escapeHtml(
        s.title
      )}</div><div class="list-row-sub">${escapeHtml(
        `${projLabel} · ${p?.name || s.presetId}`
      )}</div></div><span class="badge ${badgeCls} num">${badgeText}</span>`;
    },
    onSelect: (s) => selectChatSession(s.id),
  });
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
