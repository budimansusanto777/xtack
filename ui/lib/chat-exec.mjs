// @ts-check
// Locate agy/claude CLI binaries and run short one-shot CLI commands.
import fs from "node:fs";
import path from "node:path";
import { runProcess } from "./run-process.mjs";

/**
 * Locate a CLI executable across PATH and common user/macOS bin directories.
 */
export function resolveCliBinary(name, env = process.env, homeDir = "") {
  const dirs = [
    ...String(env.PATH || "")
      .split(path.delimiter)
      .filter(Boolean),
    homeDir ? path.join(homeDir, ".local", "bin") : "",
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].filter(Boolean);

  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning fallback directories.
    }
  }
  return null;
}

export function buildExecEnv(env, binaryPath) {
  const binDir = binaryPath ? path.dirname(binaryPath) : "";
  const existingPath = String(env.PATH || "");
  if (!binDir || existingPath.split(path.delimiter).includes(binDir)) {
    return env;
  }
  return {
    ...env,
    PATH: existingPath ? `${binDir}${path.delimiter}${existingPath}` : binDir,
  };
}

/**
 * Run a one-shot CLI command. Resolves `{ ok, stdout, stderr, error }` (plus `code` when the
 * process exited); never rejects for spawn errors, non-zero exits, or timeouts.
 * @param {string} binary
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number, children?: Set<import("node:child_process").ChildProcess> }} [opts]
 */
export async function execText(binary, args, { env, timeoutMs = 15000, children } = {}) {
  const { code, stdout, stderr, timedOut, error } = await runProcess(binary, args, {
    env: buildExecEnv(env || process.env, binary),
    timeoutMs,
    children,
  });
  if (timedOut) {
    return { ok: false, stdout, stderr, error: `${path.basename(binary)} timed out.` };
  }
  if (error) {
    return {
      ok: false,
      stdout,
      stderr,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    ok: code === 0,
    code,
    stdout,
    stderr,
    error: code === 0 ? null : (stderr || stdout || `Exited with ${code}`).trim(),
  };
}
