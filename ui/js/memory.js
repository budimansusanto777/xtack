// @ts-check
import { state } from "./state.js";
import { $, setResultBox } from "./util.js";
import { apiJson } from "./api.js";

export async function loadWorkspaceMemory() {
  const dir =
    state.workspaceMemory?.workspaceDir ||
    state.projectsRoot ||
    state.status?.defaultWorkspaceDir ||
    "";
  const data = await apiJson(
    `/api/memory?workspaceDir=${encodeURIComponent(dir)}`
  );
  state.workspaceMemory = data;
  state.dirtyMemory = false;
  $("memory-editor").value = data.content || "";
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
    await loadWorkspaceMemory();
    setResultBox(
      box,
      "ok",
      `Compacted ${res.mergedCount || 0} session note(s) into MEMORY.md.`
    );
  } catch (err) {
    setResultBox(box, "err", err.message);
  }
}
