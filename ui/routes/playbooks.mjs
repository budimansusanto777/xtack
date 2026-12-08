// @ts-check
import fs from "node:fs";
import path from "node:path";
import { readJsonBody, sendJson } from "../lib/http.mjs";

const PLAYBOOK_NAME_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;

/** Built-in /xtack-god-mode playbooks and gitignored playbooks.local overrides. */
export function createPlaybooksRoutes(ctx) {
  const { repoDir } = ctx;
  const defaultDir = path.join(repoDir, "skills/xtack-god-mode/playbooks");
  const localDir = path.join(repoDir, "skills/xtack-god-mode/playbooks.local");

  function extractTitle(markdown, fallback) {
    const match = String(markdown || "").match(/^#\s+(.+)$/m);
    return match ? match[1].trim() : fallback;
  }

  function listPlaybooks() {
    const defaultFiles = fs.existsSync(defaultDir)
      ? fs.readdirSync(defaultDir).filter((f) => f.endsWith(".md")).sort()
      : [];
    const localFiles = fs.existsSync(localDir)
      ? fs.readdirSync(localDir).filter((f) => f.endsWith(".md")).sort()
      : [];

    const defaultSet = new Set(defaultFiles.map((f) => f.replace(/\.md$/, "")));
    const customNames = localFiles
      .map((f) => f.replace(/\.md$/, ""))
      .filter((name) => !defaultSet.has(name));
    const orderedNames = [...Array.from(defaultSet).sort(), ...customNames.sort()];

    return orderedNames.map((name) => {
      const defPath = path.join(defaultDir, `${name}.md`);
      const locPath = path.join(localDir, `${name}.md`);
      const hasDefault = fs.existsSync(defPath);
      const hasOverride = fs.existsSync(locPath);
      const defaultContent = hasDefault ? fs.readFileSync(defPath, "utf8") : "";
      const localContent = hasOverride ? fs.readFileSync(locPath, "utf8") : "";
      const activeText = hasOverride ? localContent : defaultContent;
      return {
        name,
        title: extractTitle(activeText, name),
        defaultContent,
        localContent,
        hasDefault,
        hasOverride,
        isCustom: !hasDefault,
      };
    });
  }

  function validatePlaybookName(rawName) {
    const name = String(rawName || "").trim();
    if (!PLAYBOOK_NAME_RE.test(name)) {
      throw Object.assign(
        new Error(
          `Invalid playbook name "${name}". Use lowercase letters, digits, and hyphens.`
        ),
        { status: 400 }
      );
    }
    return name;
  }

  /** @returns {Promise<boolean>} true when the request was handled. */
  return async function handle(req, res, { method, pathname }) {
    if (method === "GET" && pathname === "/api/playbooks") {
      return sendJson(res, 200, { playbooks: listPlaybooks() });
    }

    const match = pathname.match(/^\/api\/playbooks\/([^/]+)$/);
    if (match && (method === "PUT" || method === "DELETE")) {
      const name = validatePlaybookName(decodeURIComponent(match[1]));
      const locPath = path.join(localDir, `${name}.md`);

      if (method === "PUT") {
        const body = await readJsonBody(req);
        const content = String(body?.content || "");
        if (!content.trim()) {
          throw Object.assign(
            new Error("Playbook content cannot be empty."),
            { status: 400 }
          );
        }
        fs.mkdirSync(localDir, { recursive: true });
        fs.writeFileSync(locPath, content);
        const playbooks = listPlaybooks();
        const playbook = playbooks.find((p) => p.name === name) || null;
        return sendJson(res, 200, { playbook, playbooks });
      }

      if (fs.existsSync(locPath)) {
        fs.unlinkSync(locPath);
      }
      return sendJson(res, 200, { playbooks: listPlaybooks() });
    }

    return false;
  };
}
