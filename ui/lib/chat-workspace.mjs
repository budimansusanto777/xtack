// @ts-check
// Validation of workspace directories requested for a chat session or turn.
import fs from "node:fs";
import path from "node:path";

export function isExistingDir(dir) {
  try {
    return Boolean(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// Empty/absent input returns "" (caller falls back); explicit bad paths are rejected.
export function resolveRequestedWorkspaceDir(raw) {
  const requested = String(raw ?? "").trim();
  if (!requested) return "";
  if (!isExistingDir(requested)) {
    throw Object.assign(
      new Error(`Workspace directory does not exist or is not a directory: ${requested}`),
      { status: 400 }
    );
  }
  return path.resolve(requested);
}

/**
 * Resolve and deduplicate an optional list of workspace directories.
 * @param {unknown} rawList
 * @returns {string[]}
 */
export function resolveRequestedWorkspaceDirs(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const resolved = resolveRequestedWorkspaceDir(item);
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}
