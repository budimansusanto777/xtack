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
  const btn = $("btn-pick-projects-root");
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

export function syncChatProjectOptions() {
  const sel = $("chat-project-select");
  if (!sel) return;
  const items = [...state.projects];
  const sessionDir = state.currentSession?.workspaceDir || "";
  const sessionInList = Boolean(sessionDir && items.some((p) => p.path === sessionDir));
  const desired =
    (sessionInList ? sessionDir : "") ||
    (items.some((p) => p.path === sel.value) ? sel.value : "") ||
    items[0]?.path ||
    "";
  sel.innerHTML = items
    .map(
      (p) =>
        `<option value="${escapeHtml(p.path)}" title="${escapeHtml(p.path)}">${escapeHtml(
          p.name
        )}</option>`
    )
    .join("");
  if (desired && items.some((p) => p.path === desired)) {
    sel.value = desired;
    if (state.currentSession && !sessionInList) {
      state.currentSession.workspaceDir = desired;
    }
  }
}
