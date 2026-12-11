// @ts-check
import { state } from "./state.js";
import { $, confirmDiscardChanges, escapeHtml, setResultBox } from "./util.js";
import { apiJson } from "./api.js";
import { createNewChatSession } from "./chat.js";

function buildCustomPlaybookTemplate(name) {
  return `# Playbook: ${name}

## When to Use
- Describe the task types or risk conditions that trigger this playbook.

## Steps
1. **Context & Scope**: map affected files, callers, and assumptions in \`ticket-*.md\`.
2. **Plan & Review**: verify boundaries, migrations, and rollback safety before editing.
3. **Implement & Test**: apply minimal scoped changes with behavior-focused tests.
4. **Verify**: run real checks via \`verifier\` and confirm before external writes.

## Verification & Gates
- Require passing test/lint/build output after the final edit.
`;
}

export function renderPlaybooksList() {
  const list = $("playbooks-list");
  const countBadge = $("playbooks-count-badge");
  if (countBadge) countBadge.textContent = String(state.playbooks.length);
  if (!list) return;
  if (state.playbooks.length === 0) {
    list.innerHTML = `<p class="state-msg pad-msg">No playbooks found.</p>`;
    return;
  }
  list.innerHTML = "";
  for (const pb of state.playbooks) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "role-item";
    btn.setAttribute("role", "option");
    const isSelected = state.selectedPlaybook === pb.name;
    btn.setAttribute("aria-selected", String(isSelected));
    const badgeCls = pb.isCustom
      ? "badge-ok"
      : pb.hasOverride
      ? "badge-warn"
      : "badge-neutral";
    const badgeLabel = pb.isCustom
      ? "Custom"
      : pb.hasOverride
      ? "Override"
      : "Default";
    btn.innerHTML = `<span>${escapeHtml(pb.name)}</span><span class="badge ${badgeCls}">${badgeLabel}</span>`;
    btn.addEventListener("click", () => {
      if (!confirmDiscardChanges(state.dirtyPlaybook, "playbook edits")) return;
      selectPlaybook(pb.name);
    });
    list.appendChild(btn);
  }
}

export function selectPlaybook(name) {
  const pb = state.playbooks.find((item) => item.name === name);
  if (!pb) return;
  state.selectedPlaybook = pb.name;
  state.dirtyPlaybook = false;
  $("playbook-dirty-badge").hidden = true;
  $("playbook-save-result").hidden = true;
  if ($("playbook-delete-confirm")) $("playbook-delete-confirm").hidden = true;

  $("playbook-title").textContent = pb.title || pb.name;
  $("playbook-path-label").textContent = pb.hasOverride
    ? `skills/xtack-god-mode/playbooks.local/${pb.name}.md`
    : `skills/xtack-god-mode/playbooks/${pb.name}.md`;

  const sourceBadge = $("playbook-source-badge");
  if (pb.isCustom) {
    sourceBadge.className = "badge badge-ok";
    sourceBadge.textContent = "CUSTOM LOCAL";
  } else if (pb.hasOverride) {
    sourceBadge.className = "badge badge-warn";
    sourceBadge.textContent = "LOCAL OVERRIDE";
  } else {
    sourceBadge.className = "badge badge-neutral";
    sourceBadge.textContent = "DEFAULT";
  }

  const defaultWrap = $("playbook-default-wrap");
  if (defaultWrap) defaultWrap.hidden = Boolean(pb.isCustom);
  $("playbook-default-content").textContent = pb.defaultContent || "";

  const editor = /** @type {HTMLTextAreaElement} */ ($("playbook-editor"));
  editor.value = pb.hasOverride ? pb.localContent : pb.defaultContent;

  const delBtn = /** @type {HTMLButtonElement} */ ($("btn-delete-playbook"));
  delBtn.textContent = pb.isCustom ? "Delete Custom" : "Reset to Default";
  delBtn.disabled = !pb.hasOverride;

  renderPlaybooksList();
}

export async function loadPlaybooks() {
  const data = await apiJson("/api/playbooks");
  state.playbooks = data.playbooks || [];
  renderPlaybooksList();
  if (state.playbooks.length > 0) {
    const keep =
      state.selectedPlaybook &&
      state.playbooks.some((p) => p.name === state.selectedPlaybook)
        ? state.selectedPlaybook
        : state.playbooks[0].name;
    selectPlaybook(keep);
  }
}

export async function saveSelectedPlaybook() {
  if (!state.selectedPlaybook) return;
  const box = $("playbook-save-result");
  const editor = /** @type {HTMLTextAreaElement} */ ($("playbook-editor"));
  try {
    const data = await apiJson(
      `/api/playbooks/${encodeURIComponent(state.selectedPlaybook)}`,
      {
        method: "PUT",
        body: JSON.stringify({ content: editor.value }),
      }
    );
    state.playbooks = data.playbooks || [];
    selectPlaybook(state.selectedPlaybook);
    setResultBox(
      box,
      "ok",
      `Saved skills/xtack-god-mode/playbooks.local/${state.selectedPlaybook}.md`
    );
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}

/** Show the inline confirm bar for deleting a custom playbook or resetting an override. */
export function openDeletePlaybookConfirm() {
  const pb = state.playbooks.find((p) => p.name === state.selectedPlaybook);
  if (!pb || !pb.hasOverride) return;
  $("playbook-delete-summary").textContent = pb.isCustom
    ? `Delete custom playbook "${pb.name}" from playbooks.local/?`
    : `Delete the local override for "${pb.name}" and go back to the built-in default?`;
  $("playbook-delete-confirm").hidden = false;
}

export async function deleteSelectedPlaybook() {
  if (!state.selectedPlaybook) return;
  const pb = state.playbooks.find((p) => p.name === state.selectedPlaybook);
  const box = $("playbook-save-result");
  $("playbook-delete-confirm").hidden = true;
  try {
    const data = await apiJson(
      `/api/playbooks/${encodeURIComponent(state.selectedPlaybook)}`,
      { method: "DELETE" }
    );
    state.playbooks = data.playbooks || [];
    if (pb?.isCustom) {
      state.selectedPlaybook = state.playbooks[0]?.name || null;
    }
    renderPlaybooksList();
    if (state.selectedPlaybook) {
      selectPlaybook(state.selectedPlaybook);
    }
    setResultBox(
      box,
      "ok",
      pb?.isCustom
        ? `Deleted custom playbook "${pb.name}".`
        : "Removed local override. Using built-in default playbook."
    );
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}

export function openNewPlaybookBar() {
  const bar = $("playbook-new-bar");
  const input = /** @type {HTMLInputElement | null} */ ($("playbook-new-name"));
  if (!bar) return;
  bar.hidden = false;
  if (input) {
    input.value = "";
    input.focus();
  }
}

export function closeNewPlaybookBar() {
  const bar = $("playbook-new-bar");
  if (bar) bar.hidden = true;
}

export async function createCustomPlaybook() {
  const input = /** @type {HTMLInputElement | null} */ ($("playbook-new-name"));
  const box = $("playbook-save-result");
  const rawName = (input?.value || "").trim().toLowerCase();
  if (!rawName) {
    setResultBox(box, "err", "Enter a playbook name (e.g. db-migration).");
    return;
  }
  if (!confirmDiscardChanges(state.dirtyPlaybook, "playbook edits")) return;
  try {
    const data = await apiJson(
      `/api/playbooks/${encodeURIComponent(rawName)}`,
      {
        method: "PUT",
        body: JSON.stringify({ content: buildCustomPlaybookTemplate(rawName) }),
      }
    );
    state.playbooks = data.playbooks || [];
    closeNewPlaybookBar();
    selectPlaybook(rawName);
    setResultBox(
      box,
      "ok",
      `Created custom playbook "${rawName}" in playbooks.local/.`
    );
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}

export async function runSelectedPlaybookInChat() {
  if (!state.selectedPlaybook) return;
  await createNewChatSession();
  const promptEl = /** @type {HTMLTextAreaElement | null} */ ($("chat-prompt"));
  if (promptEl) {
    promptEl.value = `/xtack-god-mode [playbook: ${state.selectedPlaybook}] `;
    promptEl.focus();
  }
  state.activateTab?.("tab-chat");
}
