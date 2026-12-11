// @ts-check
import { state } from "./state.js";
import { $, confirmDiscardChanges, escapeHtml } from "./util.js";
import { apiJson } from "./api.js";

export function renderRolesList() {
  const list = $("roles-list");
  $("roles-count-badge").textContent = String(state.roles.length);
  if (state.roles.length === 0) {
    list.innerHTML = `<p class="state-msg">No roles found in agents/.</p>`;
    return;
  }
  list.innerHTML = "";
  for (const role of state.roles) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "role-item";
    btn.setAttribute("role", "option");
    const isSelected = state.selectedRole === role.name;
    btn.setAttribute("aria-selected", String(isSelected));
    btn.innerHTML = `<span>${escapeHtml(role.name)}</span><span class="badge ${
      role.hasOverride ? "badge-warn" : "badge-neutral"
    }">${role.hasOverride ? "Override" : "Default"}</span>`;
    btn.addEventListener("click", () => {
      if (!confirmDiscardChanges(state.dirtyPersona, "persona edits")) return;
      selectRole(role.name);
    });
    list.appendChild(btn);
  }
}

export function selectRole(roleName) {
  const role = state.roles.find((r) => r.name === roleName);
  if (!role) return;
  state.selectedRole = role.name;
  state.dirtyPersona = false;
  $("persona-dirty-badge").hidden = true;
  $("persona-save-result").hidden = true;

  $("role-title").textContent = role.name;
  $("role-desc").textContent = role.description;
  $("role-contract").textContent = role.contract;

  const sourceBadge = $("role-source-badge");
  sourceBadge.className = `badge ${role.hasOverride ? "badge-warn" : "badge-neutral"}`;
  sourceBadge.textContent = role.hasOverride ? "LOCAL OVERRIDE" : "DEFAULT";

  $("persona-editor").value = role.hasOverride
    ? role.localPersona
    : role.defaultPersona;
  $("btn-reset-persona").disabled = !role.hasOverride;
  $("btn-em-preset").hidden = role.name !== "reviewer";
  renderRolesList();
}

export async function loadRoles() {
  const data = await apiJson("/api/roles");
  state.roles = data.roles || [];
  renderRolesList();
  if (state.roles.length > 0) {
    const keep =
      state.selectedRole &&
      state.roles.some((r) => r.name === state.selectedRole)
        ? state.selectedRole
        : state.roles[0].name;
    selectRole(keep);
  }
}
