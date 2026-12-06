// @ts-check
import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "../lib/config.mjs";
import { readJsonBody, sendJson } from "../lib/http.mjs";

/** Role contracts and personas.local overrides. */
export function createPersonasRoutes(ctx) {
  const { repoDir } = ctx;

  function listRoles() {
    const agentsDir = path.join(repoDir, "agents");
    if (!fs.existsSync(agentsDir)) return [];
    const files = fs
      .readdirSync(agentsDir)
      .filter((f) => f.endsWith(".md"))
      .sort();

    return files.map((file) => {
      const role = file.replace(/\.md$/, "");
      const contractRaw = fs.readFileSync(path.join(agentsDir, file), "utf8");
      const parsed = parseFrontmatter(contractRaw);
      const defaultPath = path.join(repoDir, "personas", `${role}.md`);
      const localPath = path.join(repoDir, "personas.local", `${role}.md`);
      const defaultPersona = fs.existsSync(defaultPath)
        ? fs.readFileSync(defaultPath, "utf8")
        : "";
      const hasOverride = fs.existsSync(localPath);
      const localPersona = hasOverride ? fs.readFileSync(localPath, "utf8") : "";
      return {
        name: role,
        description: parsed.description,
        contract: parsed.body,
        defaultPersona,
        localPersona,
        hasOverride,
      };
    });
  }

  function validateRoleName(rawRole) {
    if (!/^[a-z0-9-]+$/.test(rawRole)) {
      throw Object.assign(new Error(`Invalid role name: "${rawRole}"`), {
        status: 400,
      });
    }
    const agentPath = path.join(repoDir, "agents", `${rawRole}.md`);
    if (!fs.existsSync(agentPath)) {
      throw Object.assign(new Error(`Unknown role: "${rawRole}"`), {
        status: 404,
      });
    }
    return rawRole;
  }

  /** @returns {Promise<boolean>} true when the request was handled. */
  return async function handle(req, res, { method, pathname, reqUrl }) {
    if (method === "GET" && pathname === "/api/roles") {
      return sendJson(res, 200, { roles: listRoles() });
    }

    const personaMatch = pathname.match(/^\/api\/personas\/([^/]+)$/);
    if (personaMatch && (method === "PUT" || method === "DELETE")) {
      const role = validateRoleName(decodeURIComponent(personaMatch[1]));
      const localDir = path.join(repoDir, "personas.local");
      const localPath = path.join(localDir, `${role}.md`);

      if (method === "PUT") {
        const body = await readJsonBody(req);
        const content = String(body.content || "");
        if (!content.trim()) {
          throw Object.assign(
            new Error("Persona override content cannot be empty."),
            { status: 400 }
          );
        }
        fs.mkdirSync(localDir, { recursive: true });
        fs.writeFileSync(localPath, content);
      } else if (fs.existsSync(localPath)) {
        fs.unlinkSync(localPath);
      }

      return sendJson(res, 200, { roles: listRoles() });
    }

    return false;
  };
}
