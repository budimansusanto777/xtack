// @ts-check
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildExportsText,
  getGrafanaEnv,
  inspectCert,
  parseGhAuthStatus,
  readMcpConfigFile,
  readSkills,
  redactGhOutput,
} from "./config.mjs";

const PLUGIN_LINK_ITEMS = [
  "plugin.json",
  "agents",
  "personas",
  "rules",
  "skills",
  "mcp",
  "README.md",
];
const MCP_PACKAGES = ["phabricator", "grafana", "gcp"];
const EXPECTED_MCP_SERVERS = ["xtack-phabricator", "xtack-grafana", "xtack-gcp"];

/** External integrations (gh, Phabricator, Grafana, GCP) and plugin/status helpers. */
export function createClients(ctx) {
  const { options, repoDir, env, homeDir, installDir, arcrcPath, nowFn, defaultWorkspaceDir } = ctx;
  let phabModPromise;
  let grafanaModPromise;
  let gcpAuthModPromise;
  let gcpClientModPromise;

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

  async function loadGcpAuthMod() {
    if (!gcpAuthModPromise) {
      const modUrl = pathToFileURL(
        path.join(repoDir, "mcp/gcp/dist/src/auth.js")
      ).href;
      gcpAuthModPromise = import(modUrl);
    }
    return gcpAuthModPromise;
  }

  async function loadGcpClientMod() {
    if (!gcpClientModPromise) {
      const modUrl = pathToFileURL(
        path.join(repoDir, "mcp/gcp/dist/src/gcp.js")
      ).href;
      gcpClientModPromise = import(modUrl);
    }
    return gcpClientModPromise;
  }

  // Track spawned CLI children so shutdown() can kill them.
  const liveChildren = new Set();
  function trackChild(child, timeoutMs, onTimeout) {
    liveChildren.add(child);
    const timer = setTimeout(() => {
      onTimeout();
      child.kill("SIGTERM");
    }, timeoutMs);
    timer.unref?.();
    child.on("close", () => {
      clearTimeout(timer);
      liveChildren.delete(child);
    });
    child.on("error", () => {
      clearTimeout(timer);
      liveChildren.delete(child);
    });
  }

  /**
   * @param {string[]} args
   * @param {{ stdinText?: string, allowNonZero?: boolean, timeoutMs?: number }} [opts]
   * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
   */
  function execGh(args, { stdinText, allowNonZero = false, timeoutMs = 60000 } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn("gh", args, {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let timedOut = false;
      trackChild(child, timeoutMs, () => {
        timedOut = true;
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (/** @type {NodeJS.ErrnoException} */ err) => {
        if (err && err.code === "ENOENT") {
          const missingErr = Object.assign(
            new Error("GitHub CLI (gh) not found in PATH. Install gh and run gh auth login."),
            { code: "ENOENT" }
          );
          reject(missingErr);
          return;
        }
        reject(err);
      });
      child.on("close", (code) => {
        if (timedOut) {
          reject(new Error(`gh ${args[0] || ""} timed out after ${timeoutMs / 1000}s.`));
          return;
        }
        if (code === 0 || allowNonZero) {
          resolve({ code, stdout, stderr });
          return;
        }
        const detail = (stderr || stdout || `gh exited with code ${code}`).trim();
        if (/not logged into|gh auth login|authentication|HTTP 401/i.test(detail)) {
          reject(
            new Error(
              `GitHub CLI is not authenticated. Run gh auth login and retry. (${detail})`
            )
          );
          return;
        }
        reject(new Error(detail));
      });
      child.stdin.on("error", () => {
        // Handled via child error/close listeners; ignore EPIPE on early exit.
      });
      if (stdinText !== undefined) {
        child.stdin.write(stdinText);
      }
      child.stdin.end();
    });
  }

  async function runGh(args, stdinText) {
    const res = await execGh(args, { stdinText });
    return res.stdout;
  }

  function createGitHubClient() {
    if (options.githubClientFactory) {
      return options.githubClientFactory();
    }
    return {
      async getViewer() {
        const out = await runGh(["api", "user", "--jq", "{login: .login, name: .name}"]);
        return out.trim() ? JSON.parse(out) : {};
      },
      async getPrHeadSha(repo, prNumber) {
        const out = await runGh([
          "api",
          `repos/${repo}/pulls/${prNumber}`,
          "--jq",
          ".head.sha",
        ]);
        const sha = out.trim();
        if (!sha) {
          throw new Error(`Could not resolve head commit SHA for ${repo}#${prNumber}.`);
        }
        return sha;
      },
      /** Current unified diff for the PR (head vs base), used for re-review comparisons. */
      async getPrDiff(repo, prNumber) {
        return runGh(["pr", "diff", String(prNumber), "--repo", repo]);
      },
      async createReview(repo, prNumber, payload) {
        const out = await runGh(
          [
            "api",
            "--method",
            "POST",
            `repos/${repo}/pulls/${prNumber}/reviews`,
            "--input",
            "-",
          ],
          JSON.stringify(payload)
        );
        return out.trim() ? JSON.parse(out) : {};
      },
    };
  }

  async function getGithubStatus() {
    if (options.githubStatusFn) {
      return options.githubStatusFn();
    }
    try {
      const { code, stdout, stderr } = await execGh(["auth", "status"], {
        allowNonZero: true,
      });
      const combined = `${stdout}\n${stderr}`;
      const parsed = parseGhAuthStatus(combined);
      if (code === 0 && parsed) {
        return {
          installed: true,
          authenticated: true,
          host: parsed.host,
          account: parsed.account,
          protocol: parsed.protocol,
          scopes: parsed.scopes,
          error: null,
        };
      }
      const cleanError =
        redactGhOutput(stderr || stdout) ||
        "GitHub CLI is not authenticated. Run gh auth login.";
      return {
        installed: true,
        authenticated: false,
        host: null,
        account: null,
        protocol: null,
        scopes: [],
        error: cleanError,
      };
    } catch (err) {
      const missing = err && err.code === "ENOENT";
      return {
        installed: !missing,
        authenticated: false,
        host: null,
        account: null,
        protocol: null,
        scopes: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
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

  async function createGcpClient() {
    if (options.gcpClientFactory) {
      return options.gcpClientFactory();
    }
    const authMod = await loadGcpAuthMod();
    const clientMod = await loadGcpClientMod();
    const tokenProvider = authMod.createGoogleTokenProvider({
      env: getMergedGcpEnv(),
      homeDir,
    });
    return clientMod.createGcpClient({ tokenProvider });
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

  function getMergedGcpEnv() {
    const mcpConfigPath = path.join(installDir, "mcp_config.json");
    const { data } = readMcpConfigFile(mcpConfigPath);
    const serverEnv = data?.mcpServers?.["xtack-gcp"]?.env ?? {};
    return { ...env, ...serverEnv };
  }

  async function getGcpStatus() {
    try {
      const authMod = await loadGcpAuthMod();
      return authMod.inspectGcpAuth(getMergedGcpEnv(), homeDir);
    } catch (err) {
      return {
        configured: false,
        source: null,
        credentialPath: null,
        account: null,
        projectId: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function getPluginStatus() {
    const linked = [];
    const missingLinks = [];
    for (const item of PLUGIN_LINK_ITEMS) {
      const targetPath = path.join(installDir, item);
      const expectedTarget = path.resolve(repoDir, item);
      try {
        const st = fs.lstatSync(targetPath);
        if (st.isSymbolicLink()) {
          const resolvedLink = path.resolve(
            installDir,
            fs.readlinkSync(targetPath)
          );
          if (resolvedLink === expectedTarget) {
            linked.push(item);
            continue;
          }
        } else if (fs.existsSync(targetPath)) {
          linked.push(item);
          continue;
        }
      } catch {
        // Missing symlink falls through to missingLinks.
      }
      missingLinks.push(item);
    }

    const builtPackages = [];
    const missingBuilds = [];
    for (const pkg of MCP_PACKAGES) {
      const entryPath = path.join(repoDir, "mcp", pkg, "dist/src/index.js");
      if (fs.existsSync(entryPath)) {
        builtPackages.push(pkg);
      } else {
        missingBuilds.push(pkg);
      }
    }

    const mcpConfigPath = path.join(installDir, "mcp_config.json");
    const { exists, data, error } = readMcpConfigFile(mcpConfigPath);
    const configuredKeys = Object.keys(data?.mcpServers || {});
    const registeredServers = EXPECTED_MCP_SERVERS.filter((s) =>
      configuredKeys.includes(s)
    );
    const missingServers = EXPECTED_MCP_SERVERS.filter(
      (s) => !configuredKeys.includes(s)
    );

    return {
      ready:
        missingLinks.length === 0 &&
        missingBuilds.length === 0 &&
        missingServers.length === 0 &&
        !error,
      installDir,
      mcpConfigPath,
      mcpConfigExists: exists,
      mcpConfigError: error,
      linked,
      missingLinks,
      builtPackages,
      missingBuilds,
      registeredServers,
      missingServers,
    };
  }

  function runInstallScript(skipBuild) {
    if (options.pluginSyncFn) {
      return options.pluginSyncFn({ skipBuild, installDir, repoDir });
    }
    const scriptPath = path.join(repoDir, "scripts/install-antigravity.sh");
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`Install script not found: ${scriptPath}`);
    }
    const args = [scriptPath, "--non-interactive"];
    if (skipBuild) {
      args.push("--skip-build");
    }
    return new Promise((resolve, reject) => {
      // Pass minimal env so ambient shell vars do not overwrite mcp_config.json values.
      const childEnv = {
        PATH: env.PATH || process.env.PATH || "",
        HOME: env.HOME || homeDir,
        XTACK_INSTALL_DIR: installDir,
      };
      const child = spawn("bash", args, {
        cwd: repoDir,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let timedOut = false;
      trackChild(child, 10 * 60 * 1000, () => {
        timedOut = true;
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (timedOut) stderr += "\nInstall script timed out after 10 minutes.";
        const output = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
        resolve({ ok: code === 0, code: code ?? 1, output });
      });
    });
  }

  async function buildStatusPayload() {
    const grafanaInfo = getGrafanaEnv(installDir, env);
    const cert = inspectCert(grafanaInfo.env.GRAFANA_CERT_PATH, nowFn);
    const keyPath = grafanaInfo.env.GRAFANA_KEY_PATH || "";
    const keyExists = keyPath ? fs.existsSync(keyPath) : false;
    const phabricator = await getPhabStatus();
    const github = await getGithubStatus();
    const gcp = await getGcpStatus();
    const plugin = getPluginStatus();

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
      github,
      gcp,
      plugin,
      skills: readSkills(repoDir),
    };
  }

  return {
    liveChildren,
    loadGcpAuthMod,
    loadGcpClientMod,
    createGitHubClient,
    createPhabClient,
    createGrafana,
    createGcpClient,
    getMergedGcpEnv,
    runInstallScript,
    buildStatusPayload,
  };
}
