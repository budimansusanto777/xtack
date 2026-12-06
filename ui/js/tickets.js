// @ts-check
import { state } from "./state.js";
import { $, escapeHtml, renderSafeMarkdown } from "./util.js";
import { apiJson } from "./api.js";
import { loadWorkspaceMemory } from "./memory.js";

export async function loadTickets() {
  const dir = $("workspace-dir").value.trim();
  const list = $("tickets-list");
  list.innerHTML = `<p class="state-msg">Scanning workspace...</p>`;
  try {
    const data = await apiJson(
      `/api/tickets?dir=${encodeURIComponent(dir)}`
    );
    state.tickets = data.tickets || [];
    loadWorkspaceMemory().catch(() => {});
    $("nav-tickets-badge").textContent = String(state.tickets.length);
    if (state.tickets.length === 0) {
      list.innerHTML = `<p class="state-msg">No ticket-*.md or ticket_*.md files in ${escapeHtml(
        data.dir
      )}. Run /xtack-god-mode or /xtack-create-ticket in your repo to create one.</p>`;
      $("ticket-preview-wrap").hidden = true;
      return;
    }
    list.innerHTML = "";
    for (const item of state.tickets) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ticket-card";
      btn.setAttribute(
        "aria-current",
        String(state.selectedTicket === item.name)
      );
      const stateLabel = item.state || "unknown";
      const stateColor = item.stateColor || "gray";
      const title = item.title || item.name;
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
      )}</span><span class="badge ticket-state ticket-state-${stateColor}">${escapeHtml(
        stateLabel
      )}</span></div>${nextStepHtml}${externalOpsHtml}`;
      btn.addEventListener("click", () => loadTicketFile(data.dir, item.name));
      list.appendChild(btn);
    }
  } catch (err) {
    list.innerHTML = `<p class="state-msg">${escapeHtml(err.message)}</p>`;
  }
}

export async function loadTicketFile(dir, name) {
  state.selectedTicket = name;
  const data = await apiJson(
    `/api/tickets/file?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(
      name
    )}`
  );
  $("ticket-preview-wrap").hidden = false;
  $("ticket-preview-title").textContent = data.name;
  $("ticket-preview-meta").textContent = data.mtimeIso;
  $("ticket-preview-body").innerHTML = renderSafeMarkdown(data.content);
  await loadTickets();
}
