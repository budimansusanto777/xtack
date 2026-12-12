// @ts-check
// Single spawn helper for one-shot CLI commands (agy/claude probes, gh, install script):
// captures output, enforces a timeout, escalates SIGTERM to SIGKILL, and tracks live
// children so server shutdown can terminate them.
import { spawn } from "node:child_process";

/** Delay between SIGTERM and SIGKILL when terminating a child. */
export const KILL_GRACE_MS = 3000;

/**
 * Send SIGTERM, then SIGKILL if the child has not exited after `graceMs`.
 * @param {import("node:child_process").ChildProcess} child
 * @param {number} [graceMs]
 */
export function terminateChild(child, graceMs = KILL_GRACE_MS) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, graceMs);
  timer.unref?.();
  child.once("exit", () => clearTimeout(timer));
}

/**
 * @typedef {object} ProcessResult
 * @property {number | null} code Exit code; null on timeout, spawn error, or signal exit.
 * @property {string} stdout
 * @property {string} stderr
 * @property {boolean} timedOut
 * @property {(Error & { code?: string }) | null} error Spawn/process error (e.g. ENOENT).
 */

/**
 * Run a command to completion. Resolves (never rejects) on the first of: exit, spawn error,
 * or timeout. On timeout it resolves with the output captured so far and terminates the
 * child (SIGTERM, then SIGKILL after `killGraceMs`). The child stays in `children` until it
 * exits or errors.
 * @param {string} command
 * @param {string[]} args
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   cwd?: string,
 *   stdinText?: string,
 *   timeoutMs: number,
 *   killGraceMs?: number,
 *   children?: Set<import("node:child_process").ChildProcess>,
 * }} opts
 * @returns {Promise<ProcessResult>}
 */
export function runProcess(
  command,
  args,
  { env, cwd, stdinText, timeoutMs, killGraceMs = KILL_GRACE_MS, children }
) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env,
      cwd,
      stdio: [stdinText === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    children?.add(child);
    let stdout = "";
    let stderr = "";
    let settled = false;
    /** @param {{ code: number | null, timedOut: boolean, error: ProcessResult["error"] }} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, stdout, stderr });
    };
    const timer = setTimeout(() => {
      finish({ code: null, timedOut: true, error: null });
      terminateChild(child, killGraceMs);
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      children?.delete(child);
      finish({ code: null, timedOut: false, error: err });
    });
    child.on("close", (code) => {
      children?.delete(child);
      finish({ code, timedOut: false, error: null });
    });
    if (child.stdin) {
      child.stdin.on("error", () => {
        // Handled via child error/close listeners; ignore EPIPE on early exit.
      });
      child.stdin.end(stdinText);
    }
  });
}
