import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_DIR = path.resolve(__dirname, "..");
const MAX_BODY_BYTES = 1024 * 1024;

export function inspectCert(certPath, nowFn = Date.now) {
  const trimmed = (certPath || "").trim();
  if (!trimmed) {
    return {
      state: "missing",
      certPath: "",
      subject: null,
      validTo: null,
      remainingMinutes: null,
      error: "No client certificate path configured.",
    };
  }
  if (!fs.existsSync(trimmed)) {
    return {
      state: "missing",
      certPath: trimmed,
      subject: null,
      validTo: null,
      remainingMinutes: null,
      error: `Certificate file not found: ${trimmed}`,
    };
  }
  try {
    const pem = fs.readFileSync(trimmed, "utf8");
    const x509 = new X509Certificate(pem);
    const validToMs = Date.parse(x509.validTo);
    const remainingMinutes = Math.floor((validToMs - nowFn()) / 60000);
    let state = "valid";
    if (!Number.isFinite(validToMs) || remainingMinutes <= 0) {
      state = "expired";
    } else if (remainingMinutes < 120) {
      state = "expiring";
    }
    return {
      state,
      certPath: trimmed,
      subject: x509.subject,
      validTo: x509.validTo,
      remainingMinutes,
      error: null,
    };
  } catch (err) {
    return {
      state: "error",
      certPath: trimmed,
      subject: null,
      validTo: null,
      remainingMinutes: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function sendText(res, status, contentType, body) {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body exceeds 1 MiB limit."), {
        status: 413,
      });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON body."), { status: 400 });
  }
}

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { name: null, description: "", body: content.trim() };
  }
  const meta = {};
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if (val === ">-" || val === ">") {
      const folded = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        i += 1;
        folded.push(lines[i].trim());
      }
      val = folded.join(" ");
    } else {
      val = val.replace(/^['"]|['"]$/g, "");
    }
    meta[key] = val;
  }
  return {
    name: meta.name || null,
    description: meta.description || "",
    body: match[2].trim(),
  };
}

function readSkills(repoDir) {
  const skillsDir = path.join(repoDir, "skills");
  if (!fs.existsSync(skillsDir)) return [];
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  const skills = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillPath = path.join(skillsDir, entry.name, "SKILL.md");
    if (!fs.existsSync(skillPath)) continue;
    const parsed = parseFrontmatter(fs.readFileSync(skillPath, "utf8"));
    skills.push({
      name: parsed.name || entry.name,
      command: `/${parsed.name || entry.name}`,
      description: parsed.description,
    });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

function readMcpConfigFile(mcpConfigPath) {
  if (!fs.existsSync(mcpConfigPath)) {
    return { exists: false, data: { mcpServers: {} }, error: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
    return {
      exists: true,
      data: parsed && typeof parsed === "object" ? parsed : { mcpServers: {} },
      error: null,
    };
  } catch (err) {
    return {
      exists: true,
      data: { mcpServers: {} },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function getGrafanaEnv(installDir, env) {
  const mcpConfigPath = path.join(installDir, "mcp_config.json");
  const { exists, data, error } = readMcpConfigFile(mcpConfigPath);
  const serverEnv = data?.mcpServers?.["xtack-grafana"]?.env ?? {};
  const keys = [
    "GRAFANA_URL",
    "GRAFANA_CERT_PATH",
    "GRAFANA_KEY_PATH",
    "GRAFANA_CA_PATH",
    "GRAFANA_TOKEN",
    "GRAFANA_ORG",
  ];
  const merged = {};
  for (const k of keys) {
    const val =
      (typeof serverEnv[k] === "string" && serverEnv[k].trim()) ||
      (typeof env[k] === "string" && env[k].trim()) ||
      "";
    if (val) merged[k] = val;
  }
  return { mcpConfigPath, mcpConfigExists: exists, mcpConfigError: error, env: merged };
}

function shellEscape(val) {
  return `'${String(val).replace(/'/g, `'\\''`)}'`;
}

function buildExportsText(grafanaEnv) {
  const lines = [];
  for (const key of [
    "GRAFANA_URL",
    "GRAFANA_CERT_PATH",
    "GRAFANA_KEY_PATH",
    "GRAFANA_CA_PATH",
    "GRAFANA_TOKEN",
    "GRAFANA_ORG",
  ]) {
    if (grafanaEnv[key]) {
      lines.push(`export ${key}=${shellEscape(grafanaEnv[key])}`);
    }
  }
  return lines.join("\n");
}

function validateGrafanaPayload(body) {
  const urlStr = String(body.GRAFANA_URL || "").trim().replace(/\/+$/, "");
  if (!urlStr) {
    throw Object.assign(new Error("GRAFANA_URL is required."), { status: 400 });
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(urlStr);
  } catch {
    throw Object.assign(new Error("GRAFANA_URL must be a valid URL."), {
      status: 400,
    });
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw Object.assign(
      new Error("GRAFANA_URL must use http:// or https://."),
      { status: 400 }
    );
  }

  const certPath = String(body.GRAFANA_CERT_PATH || "").trim();
  const keyPath = String(body.GRAFANA_KEY_PATH || "").trim();
  const caPath = String(body.GRAFANA_CA_PATH || "").trim();
  const token = String(body.GRAFANA_TOKEN || "").trim();
  const org = String(body.GRAFANA_ORG || "").trim();

  if ((certPath && !keyPath) || (!certPath && keyPath)) {
    throw Object.assign(
      new Error("Provide both GRAFANA_CERT_PATH and GRAFANA_KEY_PATH for mTLS."),
      { status: 400 }
    );
  }
  if (!certPath && !token) {
    throw Object.assign(
      new Error("Provide mTLS certificate paths or a GRAFANA_TOKEN."),
      { status: 400 }
    );
  }

  const out = { GRAFANA_URL: urlStr };
  if (certPath) out.GRAFANA_CERT_PATH = certPath;
  if (keyPath) out.GRAFANA_KEY_PATH = keyPath;
  if (caPath) out.GRAFANA_CA_PATH = caPath;
  if (token) out.GRAFANA_TOKEN = token;
  if (org) out.GRAFANA_ORG = org;
  return out;
}

export function createAppHandler(options = {}) {
  const repoDir = path.resolve(options.repoDir || DEFAULT_REPO_DIR);
  const uiDir = path.resolve(options.uiDir || __dirname);
  const installDir = path.resolve(
    options.installDir || path.join(os.homedir(), ".gemini/config/plugins/xtack")
  );
  const arcrcPath =
    options.arcrcPath || path.join(os.homedir(), ".arcrc");
  const env = options.env || process.env;
  const nowFn = options.nowFn || Date.now;
  const defaultWorkspaceDir = path.resolve(
    options.defaultWorkspaceDir || repoDir
  );
  const primaryReviewsDir = path.resolve(
    options.reviewsDir || path.join(installDir, "reviews")
  );
  const reviewDirs = options.reviewsDir
    ? [primaryReviewsDir]
    : [primaryReviewsDir, path.join(repoDir, "reviews.local")];

  let phabModPromise;
  let grafanaModPromise;

  async function loadPhabMod() {
    if (!phabModPromise) {
      const modUrl = pathToFileURL(
        path.join(repoDir, "mcp/phabricator/dist/src/conduit.js")
      ).href;
      phabModPromise = import(modUrl);
    }
    return phabModPromise;
  }

  async function loadGrafanaMod() {
    if (!grafanaModPromise) {
      const modUrl = pathToFileURL(
        path.join(repoDir, "mcp/grafana/dist/src/grafana.js")
      ).href;
      grafanaModPromise = import(modUrl);
    }
    return grafanaModPromise;
  }

  async function createPhabClient() {
    const mod = await loadPhabMod();
    const config = mod.resolveConduitConfig(env, arcrcPath);
    if (options.phabClientFactory) {
      return { config, client: options.phabClientFactory(config) };
    }
    return { config, client: mod.createConduitClient(config) };
  }

  async function createGrafana(grafanaEnv) {
    const mod = await loadGrafanaMod();
    const config = mod.resolveGrafanaConfig(grafanaEnv);
    if (options.grafanaClientFactory) {
      return options.grafanaClientFactory(config);
    }
    return mod.createGrafanaClient(config);
  }

  async function getPhabStatus() {
    try {
      const mod = await loadPhabMod();
      const cfg = mod.resolveConduitConfig(env, arcrcPath);
      return {
        configured: true,
        apiUrl: cfg.apiUrl,
        tokenPrefix: cfg.token.slice(0, 4),
        certPath: cfg.certPath || null,
        cert: cfg.certPath ? inspectCert(cfg.certPath, nowFn) : null,
        error: null,
      };
    } catch (err) {
      return {
        configured: false,
        apiUrl: null,
        tokenPrefix: null,
        certPath: null,
        cert: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function buildStatusPayload() {
    const grafanaInfo = getGrafanaEnv(installDir, env);
    const cert = inspectCert(grafanaInfo.env.GRAFANA_CERT_PATH, nowFn);
    const keyPath = grafanaInfo.env.GRAFANA_KEY_PATH || "";
    const keyExists = keyPath ? fs.existsSync(keyPath) : false;
    const phabricator = await getPhabStatus();

    return {
      repoDir,
      defaultWorkspaceDir,
      grafana: {
        configured: Boolean(
          grafanaInfo.env.GRAFANA_URL &&
            ((grafanaInfo.env.GRAFANA_CERT_PATH &&
              grafanaInfo.env.GRAFANA_KEY_PATH) ||
              grafanaInfo.env.GRAFANA_TOKEN)
        ),
        mcpConfigPath: grafanaInfo.mcpConfigPath,
        mcpConfigExists: grafanaInfo.mcpConfigExists,
        mcpConfigError: grafanaInfo.mcpConfigError,
        url: grafanaInfo.env.GRAFANA_URL || "",
        certPath: grafanaInfo.env.GRAFANA_CERT_PATH || "",
        keyPath,
        keyExists,
        caPath: grafanaInfo.env.GRAFANA_CA_PATH || "",
        hasToken: Boolean(grafanaInfo.env.GRAFANA_TOKEN),
        defaultOrg: grafanaInfo.env.GRAFANA_ORG || "",
        cert,
        exportsText: buildExportsText(grafanaInfo.env),
      },
      phabricator,
      skills: readSkills(repoDir),
    };
  }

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

  function resolveWorkspaceDir(rawDir) {
    const target = path.resolve((rawDir || "").trim() || defaultWorkspaceDir);
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      throw Object.assign(new Error(`Workspace directory not found: ${target}`), {
        status: 400,
      });
    }
    return target;
  }

  function normalizeLevel(raw) {
    const val = String(raw || "").trim().toLowerCase();
    if (val === "high" || val === "blocking") return "high";
    if (val === "low" || val === "nit") return "low";
    return "medium";
  }

  function validateReviewId(rawId) {
    const match = String(rawId || "").trim().match(/^D?(\d+)$/i);
    if (!match) {
      throw Object.assign(new Error(`Invalid Differential ID: "${rawId}"`), {
        status: 400,
      });
    }
    return { revisionId: `D${match[1]}`, numId: Number(match[1]) };
  }

  function normalizeFinding(item, idx) {
    const lineNum =
      item.lineNumber !== null &&
      item.lineNumber !== undefined &&
      item.lineNumber !== ""
        ? Number(item.lineNumber)
        : null;
    const filePath =
      typeof item.filePath === "string" && item.filePath.trim()
        ? item.filePath.trim()
        : null;
    return {
      id: String(item.id || `f${idx + 1}`),
      level: normalizeLevel(item.level),
      title: String(item.title || "").trim(),
      filePath,
      lineNumber: Number.isInteger(lineNum) && lineNum > 0 ? lineNum : null,
      lineLength:
        Number.isInteger(Number(item.lineLength)) && Number(item.lineLength) > 1
          ? Number(item.lineLength)
          : 1,
      isNewFile: item.isNewFile !== false,
      content: String(item.content || "").trim(),
      selected: item.selected !== false,
    };
  }

  function findReviewPath(revisionId) {
    for (const dir of reviewDirs) {
      const candidate = path.join(dir, `${revisionId}.json`);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  function readReviewFile(filePath, fallbackId) {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const findings = Array.isArray(raw.findings)
      ? raw.findings.map(normalizeFinding)
      : [];
    return {
      revisionId: raw.revisionId || fallbackId,
      diffId: Number.isInteger(Number(raw.diffId)) ? Number(raw.diffId) : null,
      title: String(raw.title || ""),
      uri: String(raw.uri || ""),
      levels: Array.isArray(raw.levels) ? raw.levels.map(normalizeLevel) : ["high", "medium", "low"],
      createdAt: String(raw.createdAt || fs.statSync(filePath).mtime.toISOString()),
      overview: String(raw.overview || ""),
      findings,
      lastPosted: raw.lastPosted || null,
    };
  }

  function listReviews() {
    const seen = new Set();
    const out = [];
    for (const dir of reviewDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^D\d+\.json$/.test(entry.name)) continue;
        const revId = entry.name.replace(/\.json$/, "");
        if (seen.has(revId)) continue;
        seen.add(revId);
        try {
          const r = readReviewFile(path.join(dir, entry.name), revId);
          const counts = { high: 0, medium: 0, low: 0 };
          for (const f of r.findings) counts[f.level] += 1;
          out.push({
            revisionId: r.revisionId,
            diffId: r.diffId,
            title: r.title,
            uri: r.uri,
            createdAt: r.createdAt,
            counts,
            findingCount: r.findings.length,
            lastPosted: r.lastPosted,
          });
        } catch {
          // Skip malformed review JSON files without breaking the list.
        }
      }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  return async function handleRequest(req, res) {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;
    const method = (req.method || "GET").toUpperCase();

    try {
      if (method === "GET" && pathname === "/") {
        return sendText(
          res,
          200,
          "text/html; charset=utf-8",
          fs.readFileSync(path.join(uiDir, "index.html"), "utf8")
        );
      }
      if (method === "GET" && pathname === "/styles.css") {
        return sendText(
          res,
          200,
          "text/css; charset=utf-8",
          fs.readFileSync(path.join(uiDir, "styles.css"), "utf8")
        );
      }
      if (method === "GET" && pathname === "/app.js") {
        return sendText(
          res,
          200,
          "application/javascript; charset=utf-8",
          fs.readFileSync(path.join(uiDir, "app.js"), "utf8")
        );
      }

      if (method === "GET" && pathname === "/api/status") {
        return sendJson(res, 200, await buildStatusPayload());
      }

      if (method === "POST" && pathname === "/api/config/grafana") {
        const body = await readJsonBody(req);
        const existingInfo = getGrafanaEnv(installDir, env);
        // Keep previously saved token if user leaves the token field blank on update.
        const mergedInput = { ...body };
        if (
          !String(mergedInput.GRAFANA_TOKEN || "").trim() &&
          mergedInput.keepExistingToken !== false &&
          existingInfo.env.GRAFANA_TOKEN
        ) {
          mergedInput.GRAFANA_TOKEN = existingInfo.env.GRAFANA_TOKEN;
        }
        const validatedEnv = validateGrafanaPayload(mergedInput);

        const mcpConfigPath = path.join(installDir, "mcp_config.json");
        const { data } = readMcpConfigFile(mcpConfigPath);
        const servers = { ...(data.mcpServers || {}) };
        if (!servers["xtack-phabricator"]) {
          servers["xtack-phabricator"] = {
            command: process.execPath,
            args: [path.join(repoDir, "mcp/phabricator/dist/src/index.js")],
          };
        }
        const existingGrafana = servers["xtack-grafana"] || {};
        servers["xtack-grafana"] = {
          command: existingGrafana.command || process.execPath,
          args: existingGrafana.args || [
            path.join(repoDir, "mcp/grafana/dist/src/index.js"),
          ],
          env: validatedEnv,
        };

        fs.mkdirSync(installDir, { recursive: true });
        fs.writeFileSync(
          mcpConfigPath,
          JSON.stringify({ ...data, mcpServers: servers }, null, 2) + "\n"
        );

        return sendJson(res, 200, await buildStatusPayload());
      }

      if (method === "POST" && pathname === "/api/test/grafana") {
        const body = await readJsonBody(req);
        const current = getGrafanaEnv(installDir, env).env;
        const testEnv = body.GRAFANA_URL ? validateGrafanaPayload(body) : current;
        let client;
        try {
          client = await createGrafana(testEnv);
          const orgs = await client.listOrgs();
          const orgDetails = [];
          for (const org of orgs.slice(0, 5)) {
            const datasources = await client.listDatasources(org.orgId);
            orgDetails.push({ ...org, datasourceCount: datasources.length });
          }
          return sendJson(res, 200, { ok: true, orgs: orgDetails, error: null });
        } catch (err) {
          return sendJson(res, 200, {
            ok: false,
            orgs: [],
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          client?.close?.();
        }
      }

      if (method === "POST" && pathname === "/api/test/phabricator") {
        let client;
        try {
          const created = await createPhabClient();
          client = created.client;
          const whoami = await client.call("user.whoami", {});
          return sendJson(res, 200, {
            ok: true,
            apiUrl: created.config.apiUrl,
            user: {
              userName: whoami?.userName || null,
              realName: whoami?.realName || null,
            },
            error: null,
          });
        } catch (err) {
          return sendJson(res, 200, {
            ok: false,
            apiUrl: null,
            user: null,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          client?.close?.();
        }
      }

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

      if (method === "GET" && pathname === "/api/tickets") {
        const dir = resolveWorkspaceDir(reqUrl.searchParams.get("dir"));
        const files = fs
          .readdirSync(dir, { withFileTypes: true })
          .filter(
            (entry) =>
              entry.isFile() &&
              /^ticket_[A-Za-z0-9_-]+\.md$/.test(entry.name)
          )
          .map((entry) => {
            const st = fs.statSync(path.join(dir, entry.name));
            return {
              name: entry.name,
              size: st.size,
              mtimeIso: st.mtime.toISOString(),
            };
          })
          .sort((a, b) => b.mtimeIso.localeCompare(a.mtimeIso));
        return sendJson(res, 200, { dir, tickets: files });
      }

      if (method === "GET" && pathname === "/api/tickets/file") {
        const dir = resolveWorkspaceDir(reqUrl.searchParams.get("dir"));
        const name = (reqUrl.searchParams.get("name") || "").trim();
        if (!/^ticket_[A-Za-z0-9_-]+\.md$/.test(name)) {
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
        const st = fs.statSync(resolved);
        return sendJson(res, 200, {
          name,
          content: fs.readFileSync(resolved, "utf8"),
          mtimeIso: st.mtime.toISOString(),
        });
      }

      if (method === "GET" && pathname === "/api/reviews") {
        return sendJson(res, 200, { reviews: listReviews() });
      }

      const reviewMatch = pathname.match(/^\/api\/reviews\/([^/]+)$/);
      if (
        reviewMatch &&
        (method === "GET" || method === "PUT" || method === "DELETE")
      ) {
        const { revisionId } = validateReviewId(decodeURIComponent(reviewMatch[1]));
        const filePath = findReviewPath(revisionId);
        if (!filePath) {
          throw Object.assign(new Error(`Review ${revisionId} not found.`), {
            status: 404,
          });
        }
        if (method === "DELETE") {
          fs.rmSync(filePath, { force: true });
          return sendJson(res, 200, { deleted: true, revisionId });
        }
        const existing = readReviewFile(filePath, revisionId);
        if (method === "GET") {
          return sendJson(res, 200, existing);
        }

        const body = await readJsonBody(req);
        const updated = {
          ...existing,
          overview:
            typeof body.overview === "string" ? body.overview : existing.overview,
          findings: Array.isArray(body.findings)
            ? body.findings.map(normalizeFinding)
            : existing.findings,
        };
        fs.writeFileSync(filePath, JSON.stringify(updated, null, 2) + "\n");
        return sendJson(res, 200, updated);
      }

      const reviewPostMatch = pathname.match(/^\/api\/reviews\/([^/]+)\/post$/);
      if (reviewPostMatch && method === "POST") {
        const { revisionId, numId } = validateReviewId(
          decodeURIComponent(reviewPostMatch[1])
        );
        const filePath = findReviewPath(revisionId);
        if (!filePath) {
          throw Object.assign(new Error(`Review ${revisionId} not found.`), {
            status: 404,
          });
        }
        const existing = readReviewFile(filePath, revisionId);
        const body = await readJsonBody(req);
        const mode = body.mode === "publish" ? "publish" : body.mode === "draft" ? "draft" : null;
        if (!mode) {
          throw Object.assign(
            new Error('Post mode must be "draft" or "publish".'),
            { status: 400 }
          );
        }

        const findings = Array.isArray(body.findings)
          ? body.findings.map(normalizeFinding)
          : existing.findings;
        const overview =
          typeof body.overview === "string"
            ? body.overview.trim()
            : existing.overview.trim();
        const includeOverview = body.includeOverview !== false;
        const selected = findings.filter((f) => f.selected && f.content);
        const inlineFindings = selected.filter((f) => f.filePath && f.lineNumber);
        const generalFindings = selected.filter(
          (f) => !f.filePath || !f.lineNumber
        );

        const hasGeneralMessage =
          mode === "publish" &&
          ((includeOverview && overview.length > 0) || generalFindings.length > 0);
        if (inlineFindings.length === 0 && !hasGeneralMessage) {
          throw Object.assign(
            new Error(
              mode === "draft"
                ? "Select at least one inline finding (with file path and line number) for draft inline comments."
                : "Select at least one finding or include an overview to publish."
            ),
            { status: 400 }
          );
        }

        let client;
        const inlinePosted = [];
        const inlineFailed = [];
        try {
          const created = await createPhabClient();
          client = created.client;

          for (const item of inlineFindings) {
            const payload = {
              revisionID: numId,
              filePath: item.filePath,
              isNewFile: item.isNewFile,
              lineNumber: item.lineNumber,
              content: item.content,
            };
            if (existing.diffId) {
              payload.diffID = existing.diffId;
            }
            if (item.lineLength > 1) {
              payload.lineLength = item.lineLength;
            }
            try {
              await client.call("differential.createinline", payload);
              inlinePosted.push({
                id: item.id,
                filePath: item.filePath,
                lineNumber: item.lineNumber,
              });
            } catch (err) {
              inlineFailed.push({
                id: item.id,
                filePath: item.filePath,
                lineNumber: item.lineNumber,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }

          const generalParts = [];
          if (includeOverview && overview) {
            generalParts.push(overview);
          }
          if (generalFindings.length > 0) {
            const lines = generalFindings.map(
              (f) =>
                `- **[${f.level.toUpperCase()}]** ${f.title ? `${f.title}: ` : ""}${f.content}`
            );
            generalParts.push(`**General Notes**\n${lines.join("\n")}`);
          }
          const generalText = generalParts.join("\n\n");

          let published = false;
          if (mode === "publish") {
            if (inlineFailed.length > 0) {
              return sendJson(res, 200, {
                ok: false,
                mode,
                published: false,
                inlinePosted,
                inlineFailed,
                generalText,
                error: `${inlineFailed.length} inline comment(s) failed; review was not published.`,
              });
            }
            await client.call("differential.createcomment", {
              revision_id: numId,
              message: generalText,
              attach_inlines: true,
            });
            published = true;
          }

          if (published) {
            fs.rmSync(filePath, { force: true });
            return sendJson(res, 200, {
              ok: true,
              mode,
              published: true,
              deleted: true,
              inlinePosted,
              inlineFailed,
              generalCount: generalFindings.length,
              generalText: "",
              review: null,
            });
          }

          const lastPosted = {
            mode,
            at: new Date(nowFn()).toISOString(),
            inlineCount: inlinePosted.length,
            published,
          };
          const saved = { ...existing, overview, findings, lastPosted };
          fs.writeFileSync(filePath, JSON.stringify(saved, null, 2) + "\n");

          return sendJson(res, 200, {
            ok: inlineFailed.length === 0,
            mode,
            published,
            deleted: false,
            inlinePosted,
            inlineFailed,
            generalCount: generalFindings.length,
            generalText: mode === "draft" ? generalText : "",
            review: saved,
          });
        } finally {
          client?.close?.();
        }
      }

      if (method === "GET" && pathname === "/api/grafana/inspect") {
        const current = getGrafanaEnv(installDir, env).env;
        const orgParam = (reqUrl.searchParams.get("org") || "").trim() || undefined;
        const queryParam =
          (reqUrl.searchParams.get("query") || "").trim() || undefined;
        let client;
        try {
          client = await createGrafana(current);
          const orgs = await client.listOrgs();
          const alerts = await client.listAlerts({ org: orgParam, limit: 25 });
          const dashboards = await client.searchDashboards({
            org: orgParam,
            query: queryParam,
            limit: 20,
          });
          return sendJson(res, 200, { orgs, alerts, dashboards });
        } finally {
          client?.close?.();
        }
      }

      return sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const status =
        typeof err?.status === "number" && err.status >= 400 ? err.status : 500;
      return sendJson(res, status, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const port = Number(process.env.XTACK_UI_PORT) || 4317;
  const host = "127.0.0.1";
  const server = http.createServer(createAppHandler());
  server.listen(port, host, () => {
    console.log(`xtack workbench running at http://${host}:${port}`);
  });
}
