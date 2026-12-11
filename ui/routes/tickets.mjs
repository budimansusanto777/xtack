// @ts-check
import fs from "node:fs";
import path from "node:path";
import { sendJson } from "../lib/http.mjs";

const TICKET_FILE_RE = /^ticket[-_][A-Za-z0-9_-]+\.md$/;

const KNOWN_STATES = new Set([
  "INTAKE",
  "CONTEXT_LOADING",
  "INVESTIGATING",
  "PLANNING",
  "IMPLEMENTING",
  "VERIFYING",
  "READY_TO_SHIP",
  "AWAITING_CONFIRMATION",
  "SHIPPED",
  "BLOCKED",
  "ABANDONED",
]);

/**
 * Lenient, fail-soft parse of a ticket-*.md file's board-relevant summary.
 * Never throws: unparseable/missing fields fall back to "unknown"/null.
 * @param {string} text
 * @param {string} fallbackTitle
 * @returns {{ title: string, state: string, nextStep: string | null, externalOps: string | null }}
 */
export function parseTicketSummary(text, fallbackTitle) {
  const raw = typeof text === "string" ? text : "";
  const lines = raw.split(/\r?\n/);

  let title = fallbackTitle;
  const h1 = lines.find((l) => /^#\s+\S/.test(l));
  if (h1) title = h1.replace(/^#\s+/, "").trim() || title;

  // Extract the "## Progress" section body (until the next "## " heading or EOF).
  const progressStart = lines.findIndex((l) => /^##+\s*Progress\b/i.test(l));
  const progressLines =
    progressStart === -1
      ? []
      : (() => {
          const rest = lines.slice(progressStart + 1);
          const end = rest.findIndex((l) => /^##+\s*\S/.test(l));
          return end === -1 ? rest : rest.slice(0, end);
        })();

  const cleanedProgress = progressLines.map((l) => l.replace(/[`*]/g, "").trim());

  let state = "unknown";
  for (const clean of cleanedProgress) {
    const m = clean.match(/current state\s*:\s*([A-Za-z_]+)/i);
    if (m) {
      const candidate = m[1].toUpperCase();
      if (KNOWN_STATES.has(candidate)) state = candidate;
      break;
    }
  }

  let externalOps = null;
  for (const clean of cleanedProgress) {
    const m = clean.match(/external ops\s*:\s*(pending|ambiguous)/i);
    if (m) {
      externalOps = m[1].toLowerCase();
      break;
    }
  }

  const checkbox = progressLines.find((l) => /^\s*-\s*\[\s\]\s*\S/.test(l));
  let nextStep = null;
  if (checkbox) {
    nextStep = checkbox.replace(/^\s*-\s*\[\s\]\s*/, "").trim();
  } else {
    const nonEmpty = progressLines
      .map((l) => l.trim())
      .filter((l) => {
        if (!l) return false;
        const plain = l.replace(/^\s*-\s*/, "").replace(/[`*]/g, "");
        return !/^current state\s*:/i.test(plain) && !/^external ops\s*:/i.test(plain);
      });
    nextStep = nonEmpty.length > 0 ? nonEmpty[nonEmpty.length - 1] : null;
  }
  if (nextStep && nextStep.length > 140) {
    nextStep = `${nextStep.slice(0, 140)}...`;
  }

  return { title, state, nextStep, externalOps };
}

const STATE_COLOR = {
  INTAKE: "gray",
  CONTEXT_LOADING: "gray",
  INVESTIGATING: "teal",
  PLANNING: "teal",
  IMPLEMENTING: "teal",
  VERIFYING: "teal",
  READY_TO_SHIP: "amber",
  AWAITING_CONFIRMATION: "amber",
  SHIPPED: "green",
  BLOCKED: "red",
  ABANDONED: "red",
  unknown: "gray",
};

const SKIP_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "target",
  "build",
  ".next",
  ".turbo",
]);

/** ticket-*.md listing and reading inside a workspace directory. */
export function createTicketsRoutes(ctx) {
  const { defaultWorkspaceDir, projects } = ctx;

  function resolveWorkspaceDir(rawDir) {
    const fallback =
      (rawDir || "").trim() ||
      projects?.readProjectsRootPath?.() ||
      defaultWorkspaceDir;
    const target = path.resolve(fallback);
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      throw Object.assign(new Error(`Workspace directory not found: ${target}`), {
        status: 400,
      });
    }
    return target;
  }

  function readTicketsInDir(scanDir, rootDir) {
    const rel = path.relative(rootDir, scanDir);
    const projectLabel = rel || path.basename(scanDir);
    return fs
      .readdirSync(scanDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && TICKET_FILE_RE.test(entry.name))
      .map((entry) => {
        const full = path.join(scanDir, entry.name);
        const st = fs.statSync(full);
        let summary = { title: entry.name, state: "unknown", nextStep: null, externalOps: null };
        try {
          summary = parseTicketSummary(fs.readFileSync(full, "utf8"), entry.name);
        } catch {
          // fail soft: keep defaults above
        }
        return {
          name: entry.name,
          dir: scanDir,
          project: projectLabel,
          size: st.size,
          mtimeIso: st.mtime.toISOString(),
          title: summary.title,
          state: summary.state,
          stateColor: STATE_COLOR[summary.state] || "gray",
          nextStep: summary.nextStep,
          externalOps: summary.externalOps,
        };
      });
  }

  function scanTicketsTree(rootDir, maxDepth) {
    const out = [];
    const visit = (dir, depth) => {
      out.push(...readTicketsInDir(dir, rootDir));
      if (depth >= maxDepth) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith(".") || SKIP_SCAN_DIRS.has(ent.name)) continue;
        visit(path.join(dir, ent.name), depth + 1);
      }
    };
    visit(rootDir, 0);
    return out.sort((a, b) => b.mtimeIso.localeCompare(a.mtimeIso));
  }

  function resolveTicketFile(rawDir, rawName) {
    const dir = resolveWorkspaceDir(rawDir);
    const name = (rawName || "").trim();
    if (!TICKET_FILE_RE.test(name)) {
      throw Object.assign(new Error(`Invalid ticket filename: "${name}"`), {
        status: 400,
      });
    }
    const resolved = path.resolve(dir, name);
    if (path.dirname(resolved) !== dir) {
      throw Object.assign(new Error("Invalid ticket file path."), {
        status: 400,
      });
    }
    if (!fs.existsSync(resolved)) {
      throw Object.assign(new Error(`Ticket file not found: ${name}`), {
        status: 404,
      });
    }
    return { dir, name, resolved };
  }

  /** @returns {Promise<boolean>} true when the request was handled. */
  return async function handle(req, res, { method, pathname, reqUrl }) {
    if (method === "GET" && pathname === "/api/tickets") {
      const explicitDir = (reqUrl.searchParams.get("dir") || "").trim();
      const configuredRoot = projects?.readProjectsRootPath?.() || "";
      const dir = resolveWorkspaceDir(explicitDir);
      const scanMultiRepo = !explicitDir && Boolean(configuredRoot);
      const files = scanTicketsTree(dir, scanMultiRepo ? 2 : 0);
      return sendJson(res, 200, {
        dir,
        rootPath: configuredRoot,
        tickets: files,
      });
    }

    if (pathname === "/api/tickets/file") {
      if (method === "GET") {
        const { name, resolved } = resolveTicketFile(
          reqUrl.searchParams.get("dir"),
          reqUrl.searchParams.get("name")
        );
        const st = fs.statSync(resolved);
        return sendJson(res, 200, {
          name,
          content: fs.readFileSync(resolved, "utf8"),
          mtimeIso: st.mtime.toISOString(),
        });
      }
      if (method === "DELETE") {
        const { dir, name, resolved } = resolveTicketFile(
          reqUrl.searchParams.get("dir"),
          reqUrl.searchParams.get("name")
        );
        fs.rmSync(resolved, { force: true });
        return sendJson(res, 200, { deleted: true, dir, name });
      }
    }

    return false;
  };
}
