// @ts-check
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Projects root setting (settings.local.json) and project folder discovery. */
export function createProjects(ctx) {
  const { options, env, homeDir, installDir, defaultWorkspaceDir } = ctx;
  const settingsPath = path.join(installDir, "settings.local.json");

  function expandHomePath(rawPath) {
    const trimmed = String(rawPath || "").trim();
    if (!trimmed) return "";
    if (trimmed === "~") return homeDir;
    if (trimmed.startsWith("~/")) {
      return path.join(homeDir, trimmed.slice(2));
    }
    return trimmed;
  }

  function parseSingleRootPath(raw) {
    const items = Array.isArray(raw)
      ? raw
      : String(raw || "").split(/[\r\n,]+/);
    const nonEmpty = [];
    for (const item of items) {
      const expanded = expandHomePath(item);
      if (!expanded) continue;
      nonEmpty.push(path.resolve(expanded));
    }
    const unique = Array.from(new Set(nonEmpty));
    if (unique.length > 1) {
      throw Object.assign(
        new Error("Only one projects root folder can be configured."),
        { status: 400 }
      );
    }
    return unique[0] || "";
  }

  function readProjectsRootPath() {
    if (fs.existsSync(settingsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
        if (typeof parsed?.projectsRootPath === "string" && parsed.projectsRootPath.trim()) {
          return path.resolve(expandHomePath(parsed.projectsRootPath));
        }
        if (Array.isArray(parsed?.projectsRootPaths) && parsed.projectsRootPaths[0]) {
          return path.resolve(expandHomePath(parsed.projectsRootPaths[0]));
        }
      } catch {
        // Fall back to env override if local settings JSON is malformed.
      }
    }
    if (env.XTACK_PROJECTS_ROOT) {
      const first = String(env.XTACK_PROJECTS_ROOT).split(/[\r\n,]+/).find((s) => s.trim());
      if (first) return path.resolve(expandHomePath(first));
    }
    return "";
  }

  function writeProjectsRootPath(rawInput) {
    const rootPath = parseSingleRootPath(rawInput);
    if (rootPath && (!fs.existsSync(rootPath) || !fs.statSync(rootPath).isDirectory())) {
      throw Object.assign(
        new Error(`Projects root path does not exist or is not a directory: ${rootPath}`),
        { status: 400 }
      );
    }
    let existing = {};
    if (fs.existsSync(settingsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
        if (parsed && typeof parsed === "object") existing = parsed;
      } catch {
        // Replace malformed local settings JSON cleanly.
      }
    }
    fs.mkdirSync(installDir, { recursive: true });
    /** @type {Record<string, unknown>} */
    const next = {
      ...existing,
      schemaVersion: 1,
      projectsRootPath: rootPath,
    };
    delete next.projectsRootPaths;
    fs.writeFileSync(settingsPath, JSON.stringify(next, null, 2) + "\n", "utf8");
    return rootPath;
  }

  async function pickFolderNative() {
    if (typeof options.pickFolderRunner === "function") {
      return options.pickFolderRunner();
    }
    if (process.platform === "darwin") {
      const res = await new Promise((resolve) => {
        execFile(
          "osascript",
          ["-e", 'POSIX path of (choose folder with prompt "Select Projects Root Folder")'],
          { timeout: 120_000 },
          (error, stdout, stderr) => {
            resolve({ error, stdout: String(stdout || ""), stderr: String(stderr || "") });
          }
        );
      });
      if (res.error) {
        if (/-128|User canceled/i.test(res.stderr) || /-128|User canceled/i.test(res.error.message || "")) {
          return { cancelled: true, path: "" };
        }
        throw Object.assign(
          new Error(res.stderr.trim() || res.error.message || "Folder picker failed."),
          { status: 500 }
        );
      }
      const picked = res.stdout.trim();
      return { cancelled: !picked, path: picked ? path.resolve(picked) : "" };
    }
    throw Object.assign(
      new Error("Native folder picker is currently supported on macOS."),
      { status: 501 }
    );
  }

  function scanProjects(rootPath) {
    const byPath = new Map();
    const children = [];
    let rootEntry = null;

    if (rootPath && fs.existsSync(rootPath)) {
      try {
        if (fs.statSync(rootPath).isDirectory()) {
          const resolvedRoot = path.resolve(rootPath);
          rootEntry = {
            name: `All Projects (${path.basename(resolvedRoot)})`,
            path: resolvedRoot,
            root: resolvedRoot,
            isRoot: true,
            hasGit: fs.existsSync(path.join(resolvedRoot, ".git")),
          };
          byPath.set(resolvedRoot, rootEntry);

          for (const ent of fs.readdirSync(resolvedRoot, { withFileTypes: true })) {
            if (!ent.isDirectory()) continue;
            if (ent.name.startsWith(".") || ent.name === "node_modules") continue;
            const childPath = path.resolve(path.join(resolvedRoot, ent.name));
            if (byPath.has(childPath)) continue;
            const item = {
              name: ent.name,
              path: childPath,
              root: resolvedRoot,
              isRoot: false,
              hasGit: fs.existsSync(path.join(childPath, ".git")),
            };
            byPath.set(childPath, item);
            children.push(item);
          }
        }
      } catch {
        // Ignore unreadable root folder.
      }
    }

    children.sort((a, b) => a.name.localeCompare(b.name));
    if (rootEntry) {
      return [rootEntry, ...children];
    }

    if (fs.existsSync(defaultWorkspaceDir)) {
      const resolvedDefault = path.resolve(defaultWorkspaceDir);
      return [
        {
          name: path.basename(resolvedDefault),
          path: resolvedDefault,
          root: null,
          isRoot: false,
          hasGit: fs.existsSync(path.join(resolvedDefault, ".git")),
        },
      ];
    }

    return [];
  }

  function getProjectsPayload() {
    const rootPath = readProjectsRootPath();
    return {
      settingsPath,
      rootPath,
      rootPaths: rootPath ? [rootPath] : [],
      projects: scanProjects(rootPath),
      defaultWorkspaceDir,
    };
  }

  return {
    readProjectsRootPath,
    writeProjectsRootPath,
    pickFolderNative,
    getProjectsPayload,
  };
}
