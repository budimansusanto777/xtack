// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const LOCK_STALE_MS = 30_000;
const MAX_LOCK_WAIT_MS = 4_000;
const MAX_SESSION_RECAPS = 30;

function sha256(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

function validateSafeId(value, label = "id") {
  const id = String(value || "").trim();
  if (!id || !SAFE_ID_RE.test(id) || id.includes("..")) {
    throw Object.assign(new Error(`Invalid ${label}: ${id}`), { status: 400 });
  }
  return id;
}

/**
 * Derive a deterministic filesystem-safe directory name per workspace path so
 * different repositories never write into or overwrite each other's memory.
 */
export function workspaceMemoryKey(workspaceDir) {
  const resolved = path.resolve(String(workspaceDir || process.cwd()));
  const base = path
    .basename(resolved)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "workspace";
  return `${base}-${sha256(resolved).slice(0, 8)}`;
}

function writeAtomic(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

/**
 * Serialize shared MEMORY.md writes across processes via an atomic mkdir lock
 * and reclaim abandoned locks left behind by crashed processes.
 */
export async function withFileLock(lockDir, fn) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + MAX_LOCK_WAIT_MS;

  while (true) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockDir);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Lock was released between EEXIST and stat; retry acquisition.
        continue;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(
          new Error("Timed out waiting for workspace memory lock. Retry in a moment."),
          { status: 409 }
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  try {
    return await fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

export function buildDefaultMemoryContent(workspaceDir) {
  const resolved = path.resolve(String(workspaceDir || process.cwd()));
  return [
    `# Workspace Memory (${resolved})`,
    "",
    "## Decisions & Preferences",
    "",
    "## In Flight",
    "",
    "## Session Recaps",
    "",
  ].join("\n");
}

/**
 * @param {string} content
 * @param {string} sectionHeader
 * @param {string} bulletLine
 * @param {{ matchPrefix?: string }} [opts]
 */
function upsertSectionBullet(content, sectionHeader, bulletLine, { matchPrefix } = {}) {
  const lines = String(content || "").split(/\r?\n/);
  let headIdx = lines.findIndex(
    (line) => line.trim().toLowerCase() === sectionHeader.toLowerCase()
  );

  if (headIdx === -1) {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== "") lines.push("");
    lines.push(sectionHeader);
    headIdx = lines.length - 1;
  }

  let endIdx = lines.length;
  for (let i = headIdx + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  const sectionBody = lines.slice(headIdx + 1, endIdx);
  const existingIdx = matchPrefix
    ? sectionBody.findIndex((l) => l.includes(matchPrefix))
    : sectionBody.findIndex((l) => l.trim() === bulletLine.trim());

  if (existingIdx !== -1) {
    sectionBody[existingIdx] = bulletLine;
  } else {
    let insertAt = sectionBody.length;
    while (insertAt > 0 && sectionBody[insertAt - 1].trim() === "") insertAt--;
    sectionBody.splice(insertAt, 0, bulletLine);
  }

  if (sectionHeader === "## Session Recaps") {
    const bulletIndices = sectionBody
      .map((l, idx) => (l.trimStart().startsWith("- ") ? idx : -1))
      .filter((idx) => idx !== -1);
    if (bulletIndices.length > MAX_SESSION_RECAPS) {
      const dropSet = new Set(
        bulletIndices.slice(0, bulletIndices.length - MAX_SESSION_RECAPS)
      );
      const trimmed = sectionBody.filter((_, idx) => !dropSet.has(idx));
      return [
        ...lines.slice(0, headIdx + 1),
        ...trimmed,
        ...lines.slice(endIdx),
      ].join("\n");
    }
  }

  return [
    ...lines.slice(0, headIdx + 1),
    ...sectionBody,
    ...lines.slice(endIdx),
  ].join("\n");
}

const SECTION_MAP = {
  decisions: "## Decisions & Preferences",
  "in-flight": "## In Flight",
  recaps: "## Session Recaps",
};

/**
 * Create a collision-free per-workspace memory manager backed by shared
 * locked MEMORY.md plus isolated per-session note files in entries/.
 */
export function createMemoryStore({ installDir, repoDir = process.cwd(), nowFn = Date.now }) {
  const memoryRoot = path.join(path.resolve(installDir), "memory");

  function resolveWorkspace(workspaceDir) {
    const resolved = path.resolve(String(workspaceDir || repoDir));
    const key = workspaceMemoryKey(resolved);
    const dir = path.join(memoryRoot, key);
    return {
      workspaceDir: resolved,
      workspaceKey: key,
      dir,
      memoryPath: path.join(dir, "MEMORY.md"),
      entriesDir: path.join(dir, "entries"),
      lockDir: path.join(dir, ".lock"),
      metaPath: path.join(dir, "workspace.json"),
    };
  }

  function ensureWorkspaceMeta(ws) {
    if (!fs.existsSync(ws.metaPath)) {
      writeAtomic(
        ws.metaPath,
        JSON.stringify(
          { workspaceDir: ws.workspaceDir, workspaceKey: ws.workspaceKey },
          null,
          2
        ) + "\n"
      );
    }
  }

  function readEntriesUnlocked(ws) {
    if (!fs.existsSync(ws.entriesDir)) return [];
    const entries = [];
    for (const ent of fs.readdirSync(ws.entriesDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
      const sessionId = ent.name.replace(/\.md$/, "");
      if (!SAFE_ID_RE.test(sessionId)) continue;
      const fp = path.join(ws.entriesDir, ent.name);
      try {
        const raw = fs.readFileSync(fp, "utf8");
        const stat = fs.statSync(fp);
        const firstLine =
          raw
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l && !l.startsWith("#") && !l.startsWith("Updated:")) || "";
        entries.push({
          sessionId,
          filePath: fp,
          updatedAt: new Date(stat.mtimeMs).toISOString(),
          mtimeMs: stat.mtimeMs,
          content: raw,
          preview: firstLine.slice(0, 180),
        });
      } catch {
        // Ignore unreadable transient files.
      }
    }
    return entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  function getMemory(workspaceDir) {
    const ws = resolveWorkspace(workspaceDir);
    const exists = fs.existsSync(ws.memoryPath);
    const content = exists
      ? fs.readFileSync(ws.memoryPath, "utf8")
      : buildDefaultMemoryContent(ws.workspaceDir);
    const entries = readEntriesUnlocked(ws);
    return {
      workspaceDir: ws.workspaceDir,
      workspaceKey: ws.workspaceKey,
      memoryPath: ws.memoryPath,
      exists,
      content,
      version: exists ? sha256(content) : "initial",
      entriesCount: entries.length,
      entries: entries.map(({ content: _c, ...meta }) => meta),
    };
  }

  async function saveMemory({ workspaceDir, content, expectedVersion }) {
    const ws = resolveWorkspace(workspaceDir);
    if (typeof content !== "string") {
      throw Object.assign(new Error("Memory content must be a string."), { status: 400 });
    }
    const normalized = content.endsWith("\n") ? content : `${content}\n`;

    return withFileLock(ws.lockDir, () => {
      const exists = fs.existsSync(ws.memoryPath);
      const currentContent = exists ? fs.readFileSync(ws.memoryPath, "utf8") : "";
      const currentVersion = exists ? sha256(currentContent) : "initial";

      if (expectedVersion && expectedVersion !== currentVersion) {
        throw Object.assign(
          new Error(
            "MEMORY.md was updated by another session on disk. Reload latest before saving."
          ),
          { status: 409, currentVersion }
        );
      }

      ensureWorkspaceMeta(ws);
      writeAtomic(ws.memoryPath, normalized);
      return getMemory(ws.workspaceDir);
    });
  }

  async function writeSessionNote({ workspaceDir, sessionId, title, summary }) {
    const ws = resolveWorkspace(workspaceDir);
    const safeSession = validateSafeId(sessionId, "session id");
    const cleanSummary = String(summary || "").replace(/\s+/g, " ").trim();
    if (!cleanSummary) return null;

    const cleanTitle = String(title || safeSession).replace(/\s+/g, " ").trim().slice(0, 80);
    const dateTag = new Date(nowFn()).toISOString().slice(0, 16).replace("T", " ");
    const entryBody = [
      `# Session ${safeSession}: ${cleanTitle}`,
      `Updated: ${dateTag} UTC`,
      "",
      `- ${cleanSummary.slice(0, 420)}`,
      "",
    ].join("\n");

    return withFileLock(ws.lockDir, () => {
      ensureWorkspaceMeta(ws);
      const entryPath = path.join(ws.entriesDir, `${safeSession}.md`);
      writeAtomic(entryPath, entryBody);
      return {
        sessionId: safeSession,
        entryPath,
        workspaceKey: ws.workspaceKey,
      };
    });
  }

  /** @param {{ workspaceDir: string, section?: string, text: string, sessionId?: string }} note */
  async function appendMemoryNote({ workspaceDir, section = "decisions", text, sessionId }) {
    const ws = resolveWorkspace(workspaceDir);
    const cleanText = String(text || "").replace(/\s+/g, " ").trim();
    if (!cleanText) {
      throw Object.assign(new Error("Note text is required."), { status: 400 });
    }
    if (sessionId) {
      return writeSessionNote({
        workspaceDir: ws.workspaceDir,
        sessionId,
        title: section,
        summary: cleanText,
      });
    }

    const header = SECTION_MAP[String(section || "decisions").toLowerCase()];
    if (!header) {
      throw Object.assign(
        new Error("Invalid memory section. Expected decisions, in-flight, or recaps."),
        { status: 400 }
      );
    }

    const dateTag = new Date(nowFn()).toISOString().slice(0, 10);
    const bullet = `- [${dateTag}] ${cleanText.slice(0, 500)}`;

    return withFileLock(ws.lockDir, () => {
      ensureWorkspaceMeta(ws);
      const existing = fs.existsSync(ws.memoryPath)
        ? fs.readFileSync(ws.memoryPath, "utf8")
        : buildDefaultMemoryContent(ws.workspaceDir);
      const updated = upsertSectionBullet(existing, header, bullet);
      writeAtomic(
        ws.memoryPath,
        updated.endsWith("\n") ? updated : `${updated}\n`
      );
      return getMemory(ws.workspaceDir);
    });
  }

  async function compactMemory(workspaceDir) {
    const ws = resolveWorkspace(workspaceDir);
    return withFileLock(ws.lockDir, () => {
      ensureWorkspaceMeta(ws);
      const entries = readEntriesUnlocked(ws);
      let nextContent = fs.existsSync(ws.memoryPath)
        ? fs.readFileSync(ws.memoryPath, "utf8")
        : buildDefaultMemoryContent(ws.workspaceDir);

      let mergedCount = 0;
      for (const entry of entries) {
        const heading =
          entry.content
            .split(/\r?\n/)
            .find((l) => l.startsWith("# "))
            ?.replace(/^#\s*Session\s+[^:]+:\s*/, "")
            .trim() || "";
        const bulletLineText = entry.preview.replace(/^[-*]\s+/, "").trim();
        const dateTag = entry.updatedAt.slice(0, 10);
        const combined = heading && bulletLineText && !bulletLineText.startsWith(heading)
          ? `${heading}: ${bulletLineText}`
          : bulletLineText || heading;
        if (combined) {
          const line = `- [${dateTag}] (${entry.sessionId}): ${combined.slice(0, 260)}`;
          nextContent = upsertSectionBullet(nextContent, "## Session Recaps", line, {
            matchPrefix: `(${entry.sessionId}):`,
          });
          mergedCount++;
        }
        fs.rmSync(entry.filePath, { force: true });
      }

      writeAtomic(
        ws.memoryPath,
        nextContent.endsWith("\n") ? nextContent : `${nextContent}\n`
      );
      return {
        mergedCount,
        memory: getMemory(ws.workspaceDir),
      };
    });
  }

  /**
   * @param {string} workspaceDir
   * @param {{ excludeSessionId?: string, maxChars?: number }} [opts]
   */
  function readPromptContext(workspaceDir, { excludeSessionId, maxChars = 3000 } = {}) {
    const ws = resolveWorkspace(workspaceDir);
    const parts = [];
    if (fs.existsSync(ws.memoryPath)) {
      const raw = fs.readFileSync(ws.memoryPath, "utf8").trim();
      if (raw) {
        const hasUsefulBody = raw
          .split(/\r?\n/)
          .some((l) => l.trim() && !l.trim().startsWith("#"));
        if (hasUsefulBody) {
          parts.push(raw.slice(0, Math.floor(maxChars * 0.7)));
        }
      }
    }

    const entries = readEntriesUnlocked(ws).filter(
      (e) => !excludeSessionId || e.sessionId !== excludeSessionId
    );
    if (entries.length > 0) {
      const entrySnippets = entries
        .slice(0, 4)
        .map((e) => e.content.trim())
        .filter(Boolean)
        .join("\n\n");
      if (entrySnippets) {
        parts.push(`## Recent Uncompacted Session Notes\n${entrySnippets}`);
      }
    }

    const combined = parts.join("\n\n").trim();
    if (!combined) return "";
    return combined.length > maxChars
      ? `${combined.slice(0, maxChars)}\n...`
      : combined;
  }

  return {
    resolveWorkspace,
    getMemory,
    saveMemory,
    writeSessionNote,
    appendMemoryNote,
    compactMemory,
    readPromptContext,
  };
}

function parseCliArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[key] = next;
        i++;
      } else {
        out[key] = "true";
      }
    } else {
      out._.push(token);
    }
  }
  return out;
}

let invokedRealPath = null;
try {
  invokedRealPath = process.argv[1] ? fs.realpathSync(path.resolve(process.argv[1])) : null;
} catch {
  // argv[1] may not exist on disk (e.g. REPL or -e); then this module is not the CLI entry.
}
if (invokedRealPath && import.meta.url === pathToFileURL(invokedRealPath).href) {
  const args = parseCliArgs(process.argv.slice(2));
  const cmd = args._[0] || "show";
  const installDir =
    process.env.XTACK_INSTALL_DIR ||
    path.join(os.homedir(), ".gemini/config/plugins/xtack");
  const workspaceDir = path.resolve(args.workspace || process.cwd());
  const store = createMemoryStore({ installDir, repoDir: workspaceDir });

  if (cmd === "show") {
    const snap = store.readPromptContext(workspaceDir);
    const meta = store.getMemory(workspaceDir);
    console.log(
      JSON.stringify(
        {
          workspaceDir: meta.workspaceDir,
          workspaceKey: meta.workspaceKey,
          memoryPath: meta.memoryPath,
          entriesCount: meta.entriesCount,
          context: snap,
        },
        null,
        2
      )
    );
  } else if (cmd === "note") {
    const res = await store.writeSessionNote({
      workspaceDir,
      sessionId: args.session || `cli-${process.pid}`,
      title: args.title || "CLI Session",
      summary: args.text || "",
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === "append") {
    const res = await store.appendMemoryNote({
      workspaceDir,
      section: args.section || "decisions",
      text: args.text || "",
    });
    console.log(JSON.stringify({ saved: true, memoryPath: res.memoryPath }, null, 2));
  } else if (cmd === "compact") {
    const res = await store.compactMemory(workspaceDir);
    console.log(
      JSON.stringify(
        { mergedCount: res.mergedCount, memoryPath: res.memory.memoryPath },
        null,
        2
      )
    );
  } else {
    console.error("Usage: node ui/memory.mjs <show|note|append|compact> [--workspace dir]");
    process.exitCode = 1;
  }
}
