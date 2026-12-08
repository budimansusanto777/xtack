// @ts-check
import fs from "node:fs";
import path from "node:path";
import { getGrafanaEnv, readMcpConfigFile, validateGrafanaPayload } from "../lib/config.mjs";
import { readJsonBody, sendJson } from "../lib/http.mjs";

/** Setup routes: status, Grafana config, connection tests, plugin sync, Grafana inspect. */
export function createConfigRoutes(ctx) {
  const { options, repoDir, env, homeDir, installDir, clients } = ctx;
  const settingsPath = path.join(installDir, "settings.local.json");

  function readSettingsJson() {
    if (!fs.existsSync(settingsPath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeSettingsJson(next) {
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  }

  function makeProfileId(service, envName) {
    return `${service}:${envName}`
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80);
  }

  const {
    buildStatusPayload,
    createGitHubClient,
    createGrafana,
    createPhabClient,
    getMergedGcpEnv,
    loadGcpAuthMod,
    loadGcpClientMod,
    runInstallScript,
  } = clients;

  /** @returns {Promise<boolean>} true when the request was handled. */
  return async function handle(req, res, { method, pathname, reqUrl }) {
    if (method === "GET" && pathname === "/api/status") {
      return sendJson(res, 200, await buildStatusPayload());
    }

    if (method === "POST" && pathname === "/api/config/grafana") {
      const body = await readJsonBody(req);
      const existingInfo = getGrafanaEnv(installDir, env);
      // Keep previously saved token if user leaves the token field blank on update.
      const mergedInput = { ...body };
      // Never re-send the saved token to a different Grafana URL.
      const sameUrl =
        String(mergedInput.GRAFANA_URL || "").trim().replace(/\/+$/, "") ===
        String(existingInfo.env.GRAFANA_URL || "").trim().replace(/\/+$/, "");
      if (
        !String(mergedInput.GRAFANA_TOKEN || "").trim() &&
        mergedInput.keepExistingToken !== false &&
        sameUrl &&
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
      if (!servers["xtack-gcp"]) {
        servers["xtack-gcp"] = {
          command: process.execPath,
          args: [path.join(repoDir, "mcp/gcp/dist/src/index.js")],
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

    if (method === "POST" && pathname === "/api/test/github") {
      try {
        const gh = createGitHubClient();
        const viewer = await gh.getViewer();
        return sendJson(res, 200, {
          ok: true,
          user: {
            login: viewer?.login || null,
            name: viewer?.name || null,
          },
          error: null,
        });
      } catch (err) {
        return sendJson(res, 200, {
          ok: false,
          user: null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (method === "POST" && pathname === "/api/test/gcp") {
      try {
        if (options.gcpClientFactory) {
          const client = options.gcpClientFactory();
          const resProjects = await client.listProjects({ pageSize: 5 });
          return sendJson(res, 200, {
            ok: true,
            projects: resProjects?.projects || [],
            error: null,
          });
        }
        const authMod = await loadGcpAuthMod();
        const clientMod = await loadGcpClientMod();
        const tokenProvider = authMod.createGoogleTokenProvider({
          env: getMergedGcpEnv(),
          homeDir,
        });
        const client = clientMod.createGcpClient({ tokenProvider });
        const resProjects = await client.listProjects({ pageSize: 5 });
        return sendJson(res, 200, {
          ok: true,
          projects: resProjects?.projects || [],
          error: null,
        });
      } catch (err) {
        return sendJson(res, 200, {
          ok: false,
          projects: [],
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (method === "POST" && pathname === "/api/plugin/sync") {
      const body = await readJsonBody(req);
      const skipBuild = body.skipBuild === true;
      try {
        const result = await runInstallScript(skipBuild);
        const status = await buildStatusPayload();
        return sendJson(res, 200, {
          ok: Boolean(result?.ok),
          output: result?.output || "",
          status,
          error: result?.ok
            ? null
            : `Install script exited with code ${result?.code ?? 1}.`,
        });
      } catch (err) {
        return sendJson(res, 200, {
          ok: false,
          output: "",
          status: await buildStatusPayload(),
          error: err instanceof Error ? err.message : String(err),
        });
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

    if (method === "GET" && pathname === "/api/post-deploy/profiles") {
      const data = readSettingsJson();
      const profiles = Array.isArray(data.postDeployProfiles)
        ? data.postDeployProfiles
        : [];
      return sendJson(res, 200, { profiles });
    }

    if (method === "PUT" && pathname === "/api/post-deploy/profiles") {
      const body = await readJsonBody(req);
      const service = String(body?.service || "").trim();
      if (!service) {
        return sendJson(res, 400, { error: "Service name is required." });
      }
      const envName = String(body?.env || "prod").trim() || "prod";
      const win = body?.window === "15m" ? "15m" : "30m";
      const org = String(body?.org || "").trim();
      const extraQuery = String(body?.extraQuery || "").trim();
      const presetId = String(body?.presetId || "").trim();
      const id = makeProfileId(service, envName);
      const profile = {
        id,
        service,
        env: envName,
        window: win,
        org,
        extraQuery,
        presetId,
        updatedAt: new Date().toISOString(),
      };
      const existing = readSettingsJson();
      const list = Array.isArray(existing.postDeployProfiles)
        ? existing.postDeployProfiles
        : [];
      const nextProfiles = [
        profile,
        ...list.filter((p) => p && p.id !== id),
      ];
      writeSettingsJson({
        ...existing,
        schemaVersion: existing.schemaVersion || 1,
        postDeployProfiles: nextProfiles,
      });
      return sendJson(res, 200, { profile, profiles: nextProfiles });
    }

    const delMatch =
      method === "DELETE"
        ? pathname.match(/^\/api\/post-deploy\/profiles\/([^/]+)$/)
        : null;
    if (delMatch) {
      const targetId = decodeURIComponent(delMatch[1]);
      const existing = readSettingsJson();
      const list = Array.isArray(existing.postDeployProfiles)
        ? existing.postDeployProfiles
        : [];
      const nextProfiles = list.filter((p) => p && p.id !== targetId);
      writeSettingsJson({
        ...existing,
        schemaVersion: existing.schemaVersion || 1,
        postDeployProfiles: nextProfiles,
      });
      return sendJson(res, 200, { profiles: nextProfiles });
    }

    return false;
  };
}
