// @ts-check
import { state } from "./state.js";
import { $, escapeHtml, renderSafeMarkdown } from "./util.js";
import { apiJson } from "./api.js";
import { loadWorkspaceMemory } from "./memory.js";
import { createNewChatSession } from "./chat.js";

export async function loadTickets() {
  const list = $("tickets-list");
  list.innerHTML = `<p class="state-msg">Scanning workspace...</p>`;
  try {
    const data = await apiJson("/api/tickets");
    state.tickets = data.tickets || [];
    if ($("tickets-root-label")) {
      $("tickets-root-label").textContent = data.rootPath || data.dir || "";
    }
    loadWorkspaceMemory().catch(() => {});
    $("nav-tickets-badge").textContent = String(state.tickets.length);
    if (state.tickets.length === 0) {
      list.innerHTML = `<p class="state-msg">No ticket-*.md or ticket_*.md files in ${escapeHtml(
        data.dir
      )}. Run /xtack-god-mode or /xtack-create-ticket in your repo to create one.</p>`;
      $("ticket-preview-wrap").hidden = true;
      if ($("ticket-empty-panel")) $("ticket-empty-panel").hidden = false;
      return;
    }
    list.innerHTML = "";
    for (const item of state.tickets) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ticket-card";
      const itemDir = item.dir || data.dir;
      btn.setAttribute(
        "aria-current",
        String(state.selectedTicket === item.name && state.selectedTicketDir === itemDir)
      );
      const stateLabel = item.state || "unknown";
      const stateColor = item.stateColor || "gray";
      const title = item.title || item.name;
      const projHtml = item.project
        ? `<span class="badge badge-neutral mono">${escapeHtml(item.project)}</span>`
        : "";
      const nextStepHtml = item.nextStep
        ? `<div class="ticket-card-next">${escapeHtml(item.nextStep)}</div>`
        : "";
      const externalOpsHtml = item.externalOps
        ? `<span class="badge badge-err ticket-card-ext">External Ops: ${escapeHtml(
            item.externalOps
          )}</span>`
        : "";
      btn.innerHTML = `<div class="ticket-card-head"><span class="ticket-card-title">${escapeHtml(
        title
      )}</span><span class="badge-group">${projHtml}<span class="badge ticket-state ticket-state-${stateColor}">${escapeHtml(
        stateLabel
      )}</span></span></div>${nextStepHtml}${externalOpsHtml}`;
      btn.addEventListener("click", () => loadTicketFile(itemDir, item.name));
      list.appendChild(btn);
    }
  } catch (err) {
    list.innerHTML = `<p class="state-msg">${escapeHtml(err.message)}</p>`;
  }
}

export async function loadTicketFile(dir, name) {
  state.selectedTicket = name;
  state.selectedTicketDir = dir;
  const data = await apiJson(
    `/api/tickets/file?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(
      name
    )}`
  );
  if ($("ticket-empty-panel")) $("ticket-empty-panel").hidden = true;
  if ($("ticket-delete-confirm")) $("ticket-delete-confirm").hidden = true;
  $("ticket-preview-wrap").hidden = false;
  $("ticket-preview-title").textContent = data.name;
  $("ticket-preview-meta").textContent = `${dir} · ${data.mtimeIso}`;
  $("ticket-preview-body").innerHTML = renderSafeMarkdown(data.content);
  await loadTickets();
}

export async function deleteSelectedTicket() {
  if (!state.selectedTicket || !state.selectedTicketDir) return;
  const dir = state.selectedTicketDir;
  const name = state.selectedTicket;
  await apiJson(
    `/api/tickets/file?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}`,
    { method: "DELETE" }
  );
  state.selectedTicket = null;
  state.selectedTicketDir = "";
  $("ticket-preview-wrap").hidden = true;
  if ($("ticket-delete-confirm")) $("ticket-delete-confirm").hidden = true;
  if ($("ticket-empty-panel")) $("ticket-empty-panel").hidden = false;
  await loadTickets();
}

export async function openSelectedTicketInChat() {
  if (!state.selectedTicket) return;
  await createNewChatSession();
  if (state.selectedTicketDir && $("chat-project-select")) {
    const sel = /** @type {HTMLSelectElement} */ ($("chat-project-select"));
    const match = Array.from(sel.options).find((o) => o.value === state.selectedTicketDir);
    if (match) sel.value = state.selectedTicketDir;
  }
  const promptEl = /** @type {HTMLTextAreaElement | null} */ ($("chat-prompt"));
  if (promptEl) {
    promptEl.value = `Continue working on ${state.selectedTicket}`;
    promptEl.focus();
  }
  state.activateTab?.("tab-chat");
}
