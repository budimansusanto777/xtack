// @ts-check
import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function parseGhAuthStatus(output) {
  const lines = String(output || "").split(/\r?\n/);
  const blocks = [];
  let current = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Top-level unindented line marks a host block (e.g. "github.com").
    if (!/^\s/.test(rawLine) && !/^token\b/i.test(trimmed)) {
      current = {
        host: trimmed,
        account: null,
        active: null,
        protocol: null,
        scopes: [],
      };
      blocks.push(current);
      continue;
    }
    if (!current) {
      current = {
        host: null,
        account: null,
        active: null,
        protocol: null,
        scopes: [],
      };
      blocks.push(current);
    }

    const accountMatch = trimmed.match(/Logged in to\s+(\S+)\s+account\s+(\S+)/i);
    if (accountMatch) {
      current.host = accountMatch[1];
      current.account = accountMatch[2];
      continue;
    }
    const activeMatch = trimmed.match(/Active account:\s*(true|false)/i);
    if (activeMatch) {
      current.active = activeMatch[1].toLowerCase() === "true";
      continue;
    }
    const protoMatch = trimmed.match(/Git operations protocol:\s*(\S+)/i);
    if (protoMatch) {
      current.protocol = protoMatch[1];
      continue;
    }
    const scopesMatch = trimmed.match(/Token scopes:\s*(.+)$/i);
    if (scopesMatch) {
      current.scopes = scopesMatch[1]
        .split(",")
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
        .filter(Boolean);
    }
  }

  const chosen =
    blocks.find((b) => b.account && b.active !== false) ||
    blocks.find((b) => b.account) ||
    null;

  if (!chosen) {
    return null;
  }
  return {
    host: chosen.host || "github.com",
    account: chosen.account,
    protocol: chosen.protocol,
    scopes: chosen.scopes,
  };
}

export function redactGhOutput(text) {
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*[-*]?\s*Token:/i.test(line))
    .join("\n")
    .trim();
}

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

export function parseFrontmatter(content) {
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

export function readSkills(repoDir) {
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

export function readMcpConfigFile(mcpConfigPath) {
  if (!fs.existsSync(mcpConfigPath)) {
    return { exists: false, data: { mcpServers: {} }, error: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Top-level value must be a JSON object.");
    }
    return { exists: true, data: parsed, error: null };
  } catch (err) {
    return {
      exists: true,
      data: { mcpServers: {} },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

let atomicWriteSeq = 0;

/**
 * Write through a temp file in the same directory, then rename, so readers
 * never see a half-written file. `mode` is forced on the new file; without it
 * the previous file's mode is kept (as plain writeFileSync would).
 * @param {string} filePath
 * @param {string} content
 * @param {number} [mode]
 */
export function writeFileAtomic(filePath, content, mode) {
  let fileMode = mode;
  if (fileMode === undefined && fs.existsSync(filePath)) {
    fileMode = fs.statSync(filePath).mode & 0o777;
  }
  atomicWriteSeq += 1;
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${atomicWriteSeq}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, fileMode === undefined ? {} : { mode: fileMode });
    // writeFileSync's mode is masked by umask; chmod sets it exactly.
    if (fileMode !== undefined) fs.chmodSync(tmpPath, fileMode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

/** mcp_config.json can hold GRAFANA_TOKEN, so it is always owner-only (0600). */
export function writeMcpConfigFile(mcpConfigPath, data) {
  fs.mkdirSync(path.dirname(mcpConfigPath), { recursive: true });
  writeFileAtomic(mcpConfigPath, JSON.stringify(data, null, 2) + "\n", 0o600);
}

export function getGrafanaEnv(installDir, env) {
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

export function shellEscape(val) {
  return `'${String(val).replace(/'/g, `'\\''`)}'`;
}

export function buildExportsText(grafanaEnv) {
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
      // Never echo the token back to the browser.
      const value = key === "GRAFANA_TOKEN" ? "<set>" : shellEscape(grafanaEnv[key]);
      lines.push(`export ${key}=${value}`);
    }
  }
  return lines.join("\n");
}

// URL.hostname keeps the brackets around IPv6 literals.
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function validateGrafanaPayload(body) {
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
  // The token is sent as a bearer header, so plain http:// is allowed only on loopback.
  const isLoopback = LOOPBACK_HOSTNAMES.has(parsedUrl.hostname);
  if (
    parsedUrl.protocol !== "https:" &&
    !(parsedUrl.protocol === "http:" && isLoopback)
  ) {
    throw Object.assign(
      new Error(
        "GRAFANA_URL must use https:// (http:// is allowed only for localhost, 127.0.0.1, or ::1)."
      ),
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

export function readSettingsJson(installDir) {
  const settingsPath = path.join(installDir, "settings.local.json");
  if (!fs.existsSync(settingsPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function writeSettingsJson(installDir, next) {
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(
    path.join(installDir, "settings.local.json"),
    JSON.stringify(next, null, 2) + "\n",
    "utf8"
  );
}
