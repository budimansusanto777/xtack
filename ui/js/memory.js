// @ts-check
import { state } from "./state.js";
import { $, confirmDiscardChanges, setResultBox } from "./util.js";
import { apiJson } from "./api.js";

/**
 * Refresh workspace memory. Background refreshes keep unsaved editor text;
 * only `force` (an explicit Reload or a compaction) replaces it.
 * @param {{ force?: boolean }} [opts]
 */
export async function loadWorkspaceMemory({ force = false } = {}) {
  const dir =
    state.workspaceMemory?.workspaceDir ||
    state.projectsRoot ||
    state.status?.defaultWorkspaceDir ||
    "";
  const data = await apiJson(
    `/api/memory?workspaceDir=${encodeURIComponent(dir)}`
  );
  if (force || !state.dirtyMemory) {
    state.workspaceMemory = data;
    state.dirtyMemory = false;
    $("memory-editor").value = data.content || "";
  } else {
    // Keep the version the edits are based on so saving still detects conflicts.
    state.workspaceMemory = { ...data, version: state.workspaceMemory?.version };
  }
  $("memory-meta").textContent = `${data.workspaceDir} (${data.memoryPath})`;
  $("memory-entries-badge").textContent = `${data.entriesCount || 0} pending notes`;
  const preview = $("memory-entries-preview");
  if (data.entries && data.entries.length > 0) {
    preview.textContent =
      "Uncompacted session notes: " +
      data.entries.map((e) => `${e.sessionId} (${e.preview || "note"})`).join(" | ");
  } else {
    preview.textContent = "No uncompacted per-session notes pending.";
  }
  $("btn-compact-memory").disabled = (data.entriesCount || 0) === 0;
}

export async function saveWorkspaceMemory() {
  const box = $("memory-save-result");
  const dir =
    state.workspaceMemory?.workspaceDir ||
    state.projectsRoot ||
    "";
  try {
    const res = await apiJson("/api/memory", {
      method: "PUT",
      body: JSON.stringify({
        workspaceDir: dir,
        content: $("memory-editor").value,
        expectedVersion: state.workspaceMemory?.version,
      }),
    });
    state.workspaceMemory = res;
    state.dirtyMemory = false;
    setResultBox(box, "ok", `Saved ${res.memoryPath}.`);
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}

export async function compactWorkspaceMemory() {
  // Compaction rewrites MEMORY.md, so the editor has to reload afterwards.
  if (!confirmDiscardChanges(state.dirtyMemory, "memory edits")) return;
  const box = $("memory-save-result");
  const dir =
    state.workspaceMemory?.workspaceDir ||
    state.projectsRoot ||
    "";
  try {
    const res = await apiJson("/api/memory/compact", {
      method: "POST",
      body: JSON.stringify({ workspaceDir: dir }),
    });
    await loadWorkspaceMemory({ force: true });
    setResultBox(
      box,
      "ok",
      `Compacted ${res.mergedCount || 0} session note(s) into MEMORY.md.`
    );
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}
