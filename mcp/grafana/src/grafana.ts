import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import https from "node:https";

export interface GrafanaConfig {
  baseUrl: string;
  certPath?: string;
  keyPath?: string;
  caPath?: string;
  token?: string;
  defaultOrg?: string;
}

export interface OrgInfo {
  orgId: number;
  name: string;
  role?: string;
}

export interface DatasourceInfo {
  id: number;
  uid?: string;
  name: string;
  type: string;
}

export interface ExploreUrlOptions {
  datasourceUid: string;
  datasourceType: string;
  query: string;
  rangeFrom: string;
  rangeTo: string;
}

/** Builds a Grafana Explore deep link (left-pane state) for a single query. */
export function buildExploreUrl(
  baseUrl: string,
  options: ExploreUrlOptions
): string {
  const queryModel: Record<string, unknown> = {
    refId: "A",
    datasource: { type: options.datasourceType, uid: options.datasourceUid },
    expr: options.query,
  };
  if (options.datasourceType === "loki") {
    // Grafana's Loki Explore panel tags range queries with queryType "range".
    queryModel.queryType = "range";
  }
  const left = {
    datasource: options.datasourceUid,
    queries: [queryModel],
    range: { from: options.rangeFrom, to: options.rangeTo },
  };
  return `${baseUrl.replace(/\/+$/, "")}/explore?left=${encodeURIComponent(
    JSON.stringify(left)
  )}`;
}

export type GrafanaRequestFn = (
  url: string,
  options: { headers: Record<string, string>; agent?: https.Agent }
) => Promise<{ status: number; body: string }>;

export function resolveGrafanaConfig(
  env: NodeJS.ProcessEnv = process.env
): GrafanaConfig {
  const rawUrl = env.GRAFANA_URL?.trim();
  if (!rawUrl) {
    throw new Error(
      "Missing GRAFANA_URL. Set GRAFANA_URL and mTLS cert paths (GRAFANA_CERT_PATH, GRAFANA_KEY_PATH) or GRAFANA_TOKEN."
    );
  }
  const baseUrl = rawUrl.replace(/\/+$/, "");

  const certPath = env.GRAFANA_CERT_PATH?.trim() || undefined;
  const keyPath = env.GRAFANA_KEY_PATH?.trim() || undefined;
  const caPath = env.GRAFANA_CA_PATH?.trim() || undefined;
  const token = env.GRAFANA_TOKEN?.trim() || undefined;
  const defaultOrg = env.GRAFANA_ORG?.trim() || undefined;

  if ((certPath && !keyPath) || (!certPath && keyPath)) {
    throw new Error(
      "Both GRAFANA_CERT_PATH and GRAFANA_KEY_PATH must be set together for mTLS."
    );
  }

  if (!certPath && !token) {
    throw new Error(
      "Missing Grafana authentication. Configure GRAFANA_CERT_PATH + GRAFANA_KEY_PATH (mTLS) or GRAFANA_TOKEN."
    );
  }

  return { baseUrl, certPath, keyPath, caPath, token, defaultOrg };
}

export function createMtlsAgentProvider(
  certPath: string,
  keyPath: string,
  caPath?: string,
  nowFn: () => number = Date.now
) {
  let cachedSig = "";
  let cachedValidTo = "";
  let cachedValidToMs = 0;
  let cachedAgent: https.Agent | undefined;

  function statMtime(filePath: string): number {
    return fs.statSync(filePath).mtimeMs;
  }

  function assertNotExpired(validTo: string, validToMs: number) {
    if (Number.isFinite(validToMs) && nowFn() > validToMs) {
      throw new Error(
        `Grafana client certificate expired at ${validTo}. Refresh your cert (e.g. run pkictl) and retry (no MCP restart needed).`
      );
    }
  }

  function getAgent(): https.Agent {
    const sigParts = [statMtime(certPath), statMtime(keyPath)];
    if (caPath) {
      sigParts.push(statMtime(caPath));
    }
    const sig = sigParts.join(":");

    if (cachedAgent && sig === cachedSig) {
      assertNotExpired(cachedValidTo, cachedValidToMs);
      return cachedAgent;
    }

    const cert = fs.readFileSync(certPath);
    const key = fs.readFileSync(keyPath);
    const ca = caPath ? fs.readFileSync(caPath) : undefined;

    const x509 = new X509Certificate(cert);
    const validTo = x509.validTo;
    const validToMs = Date.parse(validTo);
    assertNotExpired(validTo, validToMs);

    if (cachedAgent) {
      // Close pooled keep-alive sockets bound to the rotated certificate.
      cachedAgent.destroy();
    }

    cachedAgent = new https.Agent({ cert, key, ca, keepAlive: true });
    cachedSig = sig;
    cachedValidTo = validTo;
    cachedValidToMs = validToMs;
    return cachedAgent;
  }

  function destroy() {
    if (cachedAgent) {
      cachedAgent.destroy();
      cachedAgent = undefined;
    }
  }

  return { getAgent, destroy };
}

const REQUEST_TIMEOUT_MS = 30_000;

export function defaultHttpsRequest(
  url: string,
  options: { headers: Record<string, string>; agent?: https.Agent; timeoutMs?: number }
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: "GET",
        headers: options.headers,
        agent: options.agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Grafana request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.end();
  });
}

function toEpochMs(input: string): string {
  const trimmed = input.trim();
  if (/^\d{1,12}(\.\d+)?$/.test(trimmed)) {
    return String(Math.round(Number(trimmed) * 1000));
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid timestamp: "${input}"`);
  }
  return String(ms);
}

function toLokiNs(input: string): string {
  const trimmed = input.trim();
  if (/^\d{16,}$/.test(trimmed)) {
    return trimmed;
  }
  if (/^\d{1,12}(\.\d+)?$/.test(trimmed)) {
    return (BigInt(Math.round(Number(trimmed) * 1000)) * 1_000_000n).toString();
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid timestamp: "${input}"`);
  }
  return (BigInt(ms) * 1_000_000n).toString();
}

interface RawPanel {
  id?: number;
  title?: string;
  type?: string;
  datasource?: unknown;
  targets?: Array<{
    refId?: string;
    expr?: string;
    query?: string;
    rawSql?: string;
  }>;
  panels?: RawPanel[];
}

function compactPanels(panels: RawPanel[]): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (const panel of panels) {
    if (panel.type === "row" && Array.isArray(panel.panels)) {
      result.push(...compactPanels(panel.panels));
      continue;
    }
    result.push({
      id: panel.id,
      title: panel.title,
      type: panel.type,
      datasource: panel.datasource ?? null,
      targets: Array.isArray(panel.targets)
        ? panel.targets.map((t) => ({
            refId: t.refId,
            expr: t.expr,
            query: t.query,
            rawSql: t.rawSql,
          }))
        : [],
    });
  }
  return result;
}

export function createGrafanaClient(
  config: GrafanaConfig,
  requestImpl: GrafanaRequestFn = defaultHttpsRequest
) {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const agentProvider =
    config.certPath && config.keyPath
      ? createMtlsAgentProvider(config.certPath, config.keyPath, config.caPath)
      : undefined;
  let cachedOrgs: OrgInfo[] | undefined;

  async function getJson<T>(apiPath: string, orgId?: number): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (config.token) {
      headers.Authorization = `Bearer ${config.token}`;
    }
    if (typeof orgId === "number") {
      headers["X-Grafana-Org-Id"] = String(orgId);
    }

    const agent = agentProvider ? agentProvider.getAgent() : undefined;
    let res: { status: number; body: string };
    try {
      res = await requestImpl(`${baseUrl}${apiPath}`, { headers, agent });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const redacted = config.token ? msg.replaceAll(config.token, "[REDACTED]") : msg;
      if (/cert|tls|expired|handshake|alert/i.test(redacted)) {
        throw new Error(
          `Grafana TLS request failed (${redacted}). If your client cert expired, refresh it (e.g. run pkictl) and retry.`
        );
      }
      throw new Error(`Grafana request failed: ${redacted}`);
    }

    if (res.status < 200 || res.status >= 300) {
      const snippet = res.body.slice(0, 300);
      const redacted = config.token
        ? snippet.replaceAll(config.token, "[REDACTED]")
        : snippet;
      throw new Error(`Grafana ${apiPath} failed with HTTP ${res.status}: ${redacted}`);
    }

    return JSON.parse(res.body) as T;
  }

  async function listOrgs(): Promise<OrgInfo[]> {
    const rows = await getJson<
      Array<{ orgId?: unknown; name?: unknown; role?: unknown }>
    >("/api/user/orgs");
    const orgs = rows
      .filter(
        (r): r is { orgId: number; name: string; role?: string } =>
          typeof r.orgId === "number" && typeof r.name === "string"
      )
      .map((r) => ({
        orgId: r.orgId,
        name: r.name,
        role: typeof r.role === "string" ? r.role : undefined,
      }));
    cachedOrgs = orgs;
    return orgs;
  }

  async function resolveOrgId(
    org?: string | number
  ): Promise<number | undefined> {
    const raw = org ?? config.defaultOrg;
    if (raw === undefined) {
      return undefined;
    }
    if (typeof raw === "number") {
      if (!Number.isSafeInteger(raw) || raw <= 0) {
        throw new Error(`Invalid Grafana org ID: "${raw}"`);
      }
      return raw;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return undefined;
    }
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid Grafana org ID: "${raw}"`);
      }
      return parsed;
    }

    const findOrg = (list: OrgInfo[]) =>
      list.find((o) => o.name.toLowerCase() === trimmed.toLowerCase());
    const hadCache = cachedOrgs !== undefined;
    let orgs = cachedOrgs ?? (await listOrgs());
    let match = findOrg(orgs);
    if (!match && hadCache) {
      // Cached list may be stale (new org membership); refetch once.
      orgs = await listOrgs();
      match = findOrg(orgs);
    }
    if (!match) {
      const available =
        orgs.map((o) => `${o.name} (${o.orgId})`).join(", ") || "none";
      throw new Error(
        `Grafana organization "${trimmed}" not found. Available: ${available}`
      );
    }
    return match.orgId;
  }

  async function searchDashboards(options: {
    query?: string;
    tag?: string;
    limit?: number;
    org?: string | number;
  }) {
    const orgId = await resolveOrgId(options.org);
    const params = new URLSearchParams({ type: "dash-db" });
    if (options.query?.trim()) {
      params.set("query", options.query.trim());
    }
    if (options.tag?.trim()) {
      params.set("tag", options.tag.trim());
    }
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 50);
    params.set("limit", String(limit));

    const rows = await getJson<
      Array<{
        uid?: string;
        title?: string;
        url?: string;
        folderTitle?: string;
        tags?: string[];
      }>
    >(`/api/search?${params.toString()}`, orgId);

    return rows.map((row) => ({
      uid: row.uid,
      title: row.title,
      url: row.url,
      folderTitle: row.folderTitle,
      tags: row.tags ?? [],
    }));
  }

  async function getDashboard(
    uid: string,
    includeRaw: boolean = false,
    org?: string | number
  ) {
    const trimmed = uid.trim();
    if (!trimmed) {
      throw new Error("Dashboard UID cannot be empty");
    }
    const orgId = await resolveOrgId(org);
    const data = await getJson<{
      meta?: Record<string, unknown>;
      dashboard?: {
        uid?: string;
        title?: string;
        tags?: string[];
        panels?: RawPanel[];
      };
    }>(`/api/dashboards/uid/${encodeURIComponent(trimmed)}`, orgId);

    if (includeRaw) {
      return data;
    }

    return {
      uid: data.dashboard?.uid ?? trimmed,
      title: data.dashboard?.title,
      tags: data.dashboard?.tags ?? [],
      folderTitle: data.meta?.folderTitle,
      panels: compactPanels(data.dashboard?.panels ?? []),
    };
  }

  async function listAlerts(options: {
    state?: string;
    dashboardUid?: string;
    query?: string;
    limit?: number;
    org?: string | number;
  }) {
    const orgId = await resolveOrgId(options.org);
    const params = new URLSearchParams();
    if (options.state?.trim()) {
      params.set("state", options.state.trim());
    }
    if (options.query?.trim()) {
      params.set("query", options.query.trim());
    }
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 30), 1), 100);
    if (!options.dashboardUid?.trim()) {
      params.set("limit", String(limit));
    }

    const suffix = params.toString();
    const alerts = await getJson<
      Array<{
        id?: number;
        dashboardUid?: string;
        name?: string;
        state?: string;
        newStateDate?: string;
        executionError?: string;
        url?: string;
      }>
    >(`/api/alerts${suffix ? `?${suffix}` : ""}`, orgId);

    const filtered = options.dashboardUid?.trim()
      ? alerts.filter((a) => a.dashboardUid === options.dashboardUid!.trim())
      : alerts;

    return filtered.slice(0, limit).map((a) => ({
      id: a.id,
      dashboardUid: a.dashboardUid,
      name: a.name,
      state: a.state,
      newStateDate: a.newStateDate,
      executionError: a.executionError,
      url: a.url,
    }));
  }

  async function listDatasources(
    org?: string | number
  ): Promise<DatasourceInfo[]> {
    const orgId = await resolveOrgId(org);
    // Grafana 7.5 Viewer role returns 403 on /api/datasources; /api/frontend/settings is allowed.
    const settings = await getJson<{
      datasources?: Record<string, { id?: unknown; name?: string; type?: string }>;
    }>("/api/frontend/settings", orgId);

    return Object.values(settings.datasources ?? {})
      .filter(
        (ds): ds is { id: number; uid?: string; name: string; type: string } =>
          typeof ds.id === "number" &&
          typeof ds.name === "string" &&
          typeof ds.type === "string"
      )
      .map((ds) => ({
        id: ds.id,
        ...(typeof ds.uid === "string" ? { uid: ds.uid } : {}),
        name: ds.name,
        type: ds.type,
      }));
  }

  async function resolveDatasource(
    explicitId: number | undefined,
    type: string,
    preferredName?: string,
    orgId?: number
  ): Promise<DatasourceInfo> {
    const sources = await listDatasources(orgId);
    if (typeof explicitId === "number") {
      const explicit = sources.find((s) => s.id === explicitId);
      if (!explicit) {
        throw new Error(`Grafana datasource ${explicitId} not found`);
      }
      if (explicit.type !== type) {
        throw new Error(
          `Grafana datasource ${explicitId} ("${explicit.name}") has type "${explicit.type}", expected "${type}"`
        );
      }
      return explicit;
    }
    const matching = sources.filter((s) => s.type === type);
    if (matching.length === 0) {
      throw new Error(`No Grafana datasource of type "${type}" found`);
    }
    if (preferredName) {
      const preferred = matching.find(
        (s) => s.name.toLowerCase() === preferredName.toLowerCase()
      );
      if (preferred) {
        return preferred;
      }
    }
    return matching[0];
  }

  async function queryPrometheus(options: {
    query: string;
    datasourceId?: number;
    start?: string;
    end?: string;
    step?: string;
    org?: string | number;
  }) {
    const query = options.query.trim();
    if (!query) {
      throw new Error("PromQL query cannot be empty");
    }
    const orgId = await resolveOrgId(options.org);
    const ds = await resolveDatasource(
      options.datasourceId,
      "prometheus",
      "Thanos",
      orgId
    );
    const dsId = ds.id;
    const rangeFrom = options.start ? toEpochMs(options.start) : "now-1h";
    const rangeTo = options.end ? toEpochMs(options.end) : "now";
    const exploreUrl = buildExploreUrl(baseUrl, {
      datasourceUid: ds.uid ?? String(ds.id),
      datasourceType: ds.type,
      query,
      rangeFrom,
      rangeTo,
    });

    const params = new URLSearchParams({ query });
    if (options.start && options.end) {
      params.set("start", options.start);
      params.set("end", options.end);
      params.set("step", options.step?.trim() || "60s");
      const result = await getJson(
        `/api/datasources/proxy/${dsId}/api/v1/query_range?${params.toString()}`,
        orgId
      );
      return { ...(result as Record<string, unknown>), exploreUrl };
    }

    const result = await getJson(
      `/api/datasources/proxy/${dsId}/api/v1/query?${params.toString()}`,
      orgId
    );
    return { ...(result as Record<string, unknown>), exploreUrl };
  }

  async function queryLoki(options: {
    query: string;
    datasourceId?: number;
    start?: string;
    end?: string;
    limit?: number;
    direction?: "forward" | "backward";
    org?: string | number;
  }) {
    const query = options.query.trim();
    if (!query) {
      throw new Error("LogQL query cannot be empty");
    }
    const orgId = await resolveOrgId(options.org);
    const ds = await resolveDatasource(
      options.datasourceId,
      "loki",
      undefined,
      orgId
    );
    const dsId = ds.id;

    const nowMs = Date.now();
    const endNs = options.end
      ? toLokiNs(options.end)
      : (BigInt(nowMs) * 1_000_000n).toString();
    const startNs = options.start
      ? toLokiNs(options.start)
      : (BigInt(nowMs - 60 * 60 * 1000) * 1_000_000n).toString();

    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 500);
    const params = new URLSearchParams({
      query,
      start: startNs,
      end: endNs,
      limit: String(limit),
      direction: options.direction ?? "backward",
    });

    const exploreUrl = buildExploreUrl(baseUrl, {
      datasourceUid: ds.uid ?? String(ds.id),
      datasourceType: ds.type,
      query,
      rangeFrom: (BigInt(startNs) / 1_000_000n).toString(),
      rangeTo: (BigInt(endNs) / 1_000_000n).toString(),
    });

    const result = await getJson(
      `/api/datasources/proxy/${dsId}/loki/api/v1/query_range?${params.toString()}`,
      orgId
    );
    return { ...(result as Record<string, unknown>), exploreUrl };
  }

  function close() {
    agentProvider?.destroy();
  }

  return {
    listOrgs,
    searchDashboards,
    getDashboard,
    listAlerts,
    listDatasources,
    queryPrometheus,
    queryLoki,
    close,
  };
}
