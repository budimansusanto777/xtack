// @ts-check
import { state } from "./state.js";
import { $, escapeHtml, setResultBox } from "./util.js";
import { apiJson } from "./api.js";
import { renderChatHeader } from "./chat.js";

export async function loadProjects() {
  const data = await apiJson("/api/projects");
  state.projects = data.projects || [];
  state.projectsRoot = data.rootPath || "";
  renderProjectsConfig(data);
  syncChatProjectOptions();
}

export function renderProjectsConfig(data) {
  const display = $("cfg-projects-root-display");
  if (display) {
    display.textContent = data.rootPath || "Not set (using default workspace)";
  }
  const clearBtn = $("btn-clear-projects-root");
  if (clearBtn) {
    clearBtn.disabled = !data.rootPath;
  }
  const pathEl = $("settings-file-path");
  if (pathEl && data.settingsPath) {
    pathEl.textContent = data.settingsPath;
  }
  const repoProjects = (data.projects || []).filter((p) => !p.isRoot);
  const count = repoProjects.length;
  const badge = $("projects-count-badge");
  if (badge) {
    badge.textContent = `${count} project${count === 1 ? "" : "s"}`;
  }
  const preview = $("projects-discovered-preview");
  if (preview) {
    if (count === 0) {
      preview.textContent = "No project folders discovered yet.";
    } else {
      const names = repoProjects.slice(0, 12).map((p) => p.name).join(", ");
      preview.textContent = `Discovered (${count}): ${names}${count > 12 ? ", ..." : ""}`;
    }
  }
}

export async function pickProjectsRoot() {
  const btn = /** @type {HTMLButtonElement} */ ($("btn-pick-projects-root"));
  const box = $("projects-save-result");
  btn.disabled = true;
  setResultBox(box, "info", "Waiting for folder selection...");
  try {
    const data = await apiJson("/api/projects/pick-root", { method: "POST" });
    state.projects = data.projects || [];
    state.projectsRoot = data.rootPath || "";
    renderProjectsConfig(data);
    syncChatProjectOptions();
    if (data.cancelled) {
      box.hidden = true;
    } else {
      const repoCount = state.projects.filter((p) => !p.isRoot).length;
      renderChatHeader();
      setResultBox(
        box,
        "ok",
        `Selected ${data.rootPath} (${repoCount} project(s) found).`
      );
    }
  } catch (err) {
    setResultBox(box, "err", err.message);
  } finally {
    btn.disabled = false;
  }
}

export async function clearProjectsRoot() {
  const box = $("projects-save-result");
  try {
    const data = await apiJson("/api/projects/roots", {
      method: "PUT",
      body: JSON.stringify({ rootPath: "" }),
    });
    state.projects = data.projects || [];
    state.projectsRoot = data.rootPath || "";
    renderProjectsConfig(data);
    syncChatProjectOptions();
    setResultBox(box, "ok", "Cleared custom projects root folder.");
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}

function getRootProject() {
  return state.projects.find((p) => p.isRoot) || null;
}

function getRepoProjects() {
  return state.projects.filter((p) => !p.isRoot);
}

/**
 * Resolve valid selected workspace directories, falling back to root/default if none checked.
 * @returns {string[]}
 */
export function getSelectedProjectDirs() {
  const known = new Set(state.projects.map((p) => p.path));
  const valid = (state.selectedProjectDirs || []).filter((d) => known.has(d));
  if (valid.length > 0) return valid;
  const fallback = getRootProject()?.path || state.projects[0]?.path || "";
  return fallback ? [fallback] : [];
}

/**
 * Primary workspace directory for single-directory callers (e.g. Post-Deploy).
 * @returns {string}
 */
export function getPrimaryProjectDir() {
  return getSelectedProjectDirs()[0] || "";
}

/**
 * Update selected project directories and sync the active session if present.
 * @param {string[]} dirs
 */
export function setSelectedProjectDirs(dirs) {
  const known = new Set(state.projects.map((p) => p.path));
  const next = [];
  const seen = new Set();
  for (const d of dirs || []) {
    if (known.has(d) && !seen.has(d)) {
      seen.add(d);
      next.push(d);
    }
  }
  state.selectedProjectDirs = next;
  if (state.currentSession) {
    const effective = getSelectedProjectDirs();
    state.currentSession.workspaceDirs = effective;
    state.currentSession.workspaceDir = effective[0] || state.currentSession.workspaceDir;
  }
  renderProjectChecklist();
  renderChatHeader();
}

export function toggleProjectPopover(forceOpen) {
  const popover = $("chat-project-popover");
  const trigger = $("btn-chat-projects");
  if (!popover || !trigger) return;
  const nextOpen = typeof forceOpen === "boolean" ? forceOpen : popover.hidden;
  popover.hidden = !nextOpen;
  trigger.setAttribute("aria-expanded", String(nextOpen));
  if (nextOpen) {
    const filter = /** @type {HTMLInputElement | null} */ ($("chat-project-filter"));
    if (filter && !filter.hidden) {
      filter.focus();
    }
  }
}

export function renderProjectChecklist() {
  const listEl = $("chat-project-checklist");
  const trigger = $("btn-chat-projects");
  const filterEl = /** @type {HTMLInputElement | null} */ ($("chat-project-filter"));
  if (!listEl || !trigger) return;

  const rootItem = getRootProject();
  const repoItems = getRepoProjects();
  const selectedSet = new Set(state.selectedProjectDirs || []);
  const allSelected =
    (rootItem && selectedSet.has(rootItem.path)) ||
    (repoItems.length > 0 && repoItems.every((p) => selectedSet.has(p.path)));
  const someSelected =
    !allSelected && repoItems.some((p) => selectedSet.has(p.path));

  if (filterEl) {
    filterEl.hidden = repoItems.length <= 6;
  }
  const needle = (filterEl?.value || "").trim().toLowerCase();
  const visibleRepos = needle
    ? repoItems.filter((p) => p.name.toLowerCase().includes(needle))
    : repoItems;

  const allLabel = rootItem
    ? rootItem.name
    : `All Projects (${repoItems.length})`;

  const rows = [];
  if (rootItem || repoItems.length > 0) {
    rows.push(`
      <label class="project-picker-item is-all-item" title="${escapeHtml(
        rootItem?.path || "Select all repositories"
      )}">
        <input type="checkbox" data-project-all="1" ${allSelected ? "checked" : ""} />
        <span class="project-picker-name">${escapeHtml(allLabel)}</span>
      </label>
    `);
  }
  for (const p of visibleRepos) {
    const checked = allSelected || selectedSet.has(p.path);
    rows.push(`
      <label class="project-picker-item" title="${escapeHtml(p.path)}">
        <input type="checkbox" data-project-path="${escapeHtml(p.path)}" ${
      checked ? "checked" : ""
    } />
        <span class="project-picker-name">${escapeHtml(p.name)}</span>
      </label>
    `);
  }
  if (rows.length === 0) {
    rows.push(`<p class="state-msg pad-msg">No repositories found.</p>`);
  }
  listEl.innerHTML = rows.join("");

  const allCb = /** @type {HTMLInputElement | null} */ (
    listEl.querySelector('input[data-project-all="1"]')
  );
  if (allCb) {
    allCb.indeterminate = someSelected;
  }

  // Update trigger label and tooltip.
  if (allSelected) {
    trigger.textContent = rootItem ? rootItem.name : "All Projects";
    trigger.title = rootItem?.path || "All Projects";
  } else {
    const chosenRepos = repoItems.filter((p) => selectedSet.has(p.path));
    if (chosenRepos.length === 0) {
      trigger.textContent = rootItem ? `${rootItem.name} (default)` : "Select projects";
      trigger.title = rootItem?.path || "No repo checked (defaults to All Projects)";
    } else if (chosenRepos.length === 1) {
      trigger.textContent = chosenRepos[0].name;
      trigger.title = chosenRepos[0].path;
    } else {
      trigger.textContent = `${chosenRepos[0].name} +${chosenRepos.length - 1}`;
      trigger.title = chosenRepos.map((p) => p.name).join(", ");
    }
  }
}

/**
 * Handle checkbox changes inside `#chat-project-checklist`.
 * @param {EventTarget | null} rawTarget
 */
export function handleProjectChecklistChange(rawTarget) {
  const target = /** @type {HTMLInputElement | null} */ (rawTarget);
  if (!target || target.type !== "checkbox") return;

  const rootItem = getRootProject();
  const repoItems = getRepoProjects();
  const allRepoPaths = repoItems.map((p) => p.path);

  if (target.dataset.projectAll === "1") {
    if (target.checked) {
      setSelectedProjectDirs(rootItem ? [rootItem.path] : allRepoPaths);
    } else {
      setSelectedProjectDirs([]);
    }
    return;
  }

  const clickedPath = target.dataset.projectPath;
  if (!clickedPath) return;

  const prevSet = new Set(state.selectedProjectDirs || []);
  const wasAll =
    (rootItem && prevSet.has(rootItem.path)) ||
    (allRepoPaths.length > 0 && allRepoPaths.every((p) => prevSet.has(p)));

  const nextSet = new Set(wasAll ? allRepoPaths : Array.from(prevSet).filter((p) => p !== rootItem?.path));
  if (target.checked) {
    nextSet.add(clickedPath);
  } else {
    nextSet.delete(clickedPath);
  }

  if (rootItem && allRepoPaths.length > 0 && allRepoPaths.every((p) => nextSet.has(p))) {
    setSelectedProjectDirs([rootItem.path]);
  } else {
    setSelectedProjectDirs(allRepoPaths.filter((p) => nextSet.has(p)));
  }
}

export function syncChatProjectOptions() {
  const known = new Set(state.projects.map((p) => p.path));
  const sessDirs = Array.isArray(state.currentSession?.workspaceDirs)
    ? state.currentSession.workspaceDirs.filter((d) => known.has(d))
    : [];
  const sessSingle =
    state.currentSession?.workspaceDir && known.has(state.currentSession.workspaceDir)
      ? [state.currentSession.workspaceDir]
      : [];
  const currentValid = (state.selectedProjectDirs || []).filter((d) => known.has(d));

  const desired =
    sessDirs.length > 0
      ? sessDirs
      : sessSingle.length > 0
      ? sessSingle
      : currentValid.length > 0
      ? currentValid
      : state.projects[0]?.path
      ? [state.projects[0].path]
      : [];

  state.selectedProjectDirs = desired;
  if (state.currentSession && sessDirs.length === 0 && sessSingle.length === 0 && desired.length > 0) {
    state.currentSession.workspaceDirs = desired;
    state.currentSession.workspaceDir = desired[0];
  }
  renderProjectChecklist();
}
