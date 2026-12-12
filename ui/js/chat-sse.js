// @ts-check
// Live chat turns: send a turn, attach to a running one, and render its SSE stream.
import { state } from "./state.js";
import { $, escapeHtml, renderSafeMarkdown, setResultBox } from "./util.js";
import { CSRF_HEADER } from "./api.js";
import { getSelectedProjectDirs } from "./projects.js";
import { loadWorkspaceMemory } from "./memory.js";
import {
  activeChatPreset,
  isNearChatBottom,
  renderChatHeader,
  renderChatTurns,
  scrollChatToBottom,
} from "./chat.js";
import {
  buildToolRowsInnerHtml,
  formatToolSummary,
  markPermissionResolved,
  renderPermissionCard,
} from "./chat-tools.js";
import { buildAttachmentsHtml, renderPendingAttachments } from "./chat-attachments.js";
import {
  createNewChatSession,
  renderChatSessionsList,
  selectChatSession,
} from "./chat-sessions.js";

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
