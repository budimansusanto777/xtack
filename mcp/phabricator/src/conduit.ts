import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";

export interface ConduitConfig {
  apiUrl: string;
  token: string;
  certPath?: string;
  keyPath?: string;
  caPath?: string;
}

interface ArcrcFile {
  config?: {
    "https.user-cert"?: string;
    "https.user-key"?: string;
    "https.cabundle"?: string;
  };
  hosts?: Record<string, { token?: string }>;
}

interface ConduitEnvelope<T> {
  result: T | null;
  error_code: string | null;
  error_info: string | null;
}

export interface SearchResult<T = Record<string, unknown>> {
  data: T[];
  cursor?: Record<string, unknown>;
}

export interface CreateTaskOptions {
  title: string;
  description: string;
  priority?: string;
  projectPhids?: string[];
  ownerPhid?: string;
  parentPhid?: string;
  allowDuplicate?: boolean;
}

export interface CreateTaskResult {
  created: boolean;
  duplicateFound: boolean;
  id: number;
  taskId: string;
  phid: string | null;
  title: string;
  uri: string;
}

export function parsePhabId(raw: string, prefix: "T" | "D"): number {
  const trimmed = raw.trim();
  const match = trimmed.match(new RegExp(`^(?:${prefix})?(\\d+)$`, "i"));
  if (!match) {
    throw new Error(`Invalid Phabricator ${prefix} ID: "${raw}"`);
  }
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Invalid Phabricator ${prefix} ID: "${raw}"`);
  }
  return id;
}

export function normalizeApiUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("Phabricator URL cannot be empty");
  }
  return trimmed.endsWith("/api") ? `${trimmed}/` : `${trimmed}/api/`;
}

function expandHome(filePath: string): string {
  const trimmed = filePath.trim();
  if (trimmed.startsWith("~/")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function readOptionalArcrc(arcrcPath: string): {
  parsed?: ArcrcFile;
  readError?: string;
} {
  try {
    return {
      parsed: JSON.parse(fs.readFileSync(arcrcPath, "utf8")) as ArcrcFile,
    };
  } catch (err) {
    return {
      readError: err instanceof Error ? err.message : String(err),
    };
  }
}

function resolveTlsPaths(
  env: NodeJS.ProcessEnv,
  arcrc?: ArcrcFile
): Pick<ConduitConfig, "certPath" | "keyPath" | "caPath"> {
  const rawCert = env.PHABRICATOR_CERT_PATH ?? arcrc?.config?.["https.user-cert"];
  const rawKey = env.PHABRICATOR_KEY_PATH ?? arcrc?.config?.["https.user-key"];
  const rawCa = env.PHABRICATOR_CA_PATH ?? arcrc?.config?.["https.cabundle"];

  const certPath = rawCert?.trim() ? expandHome(rawCert) : undefined;
  const keyPath = rawKey?.trim() ? expandHome(rawKey) : undefined;
  const caPath = rawCa?.trim() ? expandHome(rawCa) : undefined;

  if ((certPath && !keyPath) || (!certPath && keyPath)) {
    throw new Error(
      "Both Phabricator client cert and key paths must be configured together."
    );
  }

  const tls: Pick<ConduitConfig, "certPath" | "keyPath" | "caPath"> = {};
  if (certPath) tls.certPath = certPath;
  if (keyPath) tls.keyPath = keyPath;
  if (caPath) tls.caPath = caPath;
  return tls;
}

export function resolveConduitConfig(
  env: NodeJS.ProcessEnv = process.env,
  arcrcPath: string = path.join(os.homedir(), ".arcrc")
): ConduitConfig {
  const envUrl = env.PHABRICATOR_URL?.trim();
  const envToken = env.PHABRICATOR_TOKEN?.trim();
  const { parsed, readError } = readOptionalArcrc(arcrcPath);
  const tls = resolveTlsPaths(env, parsed);

  if (envUrl && envToken) {
    return { apiUrl: normalizeApiUrl(envUrl), token: envToken, ...tls };
  }

  if (!parsed) {
    throw new Error(
      `Missing Phabricator credentials. Set PHABRICATOR_URL and PHABRICATOR_TOKEN, or configure ${arcrcPath} (${readError}).`
    );
  }

  const entries = Object.entries(parsed.hosts ?? {}).filter(
    ([, value]) => typeof value?.token === "string" && value.token.trim().length > 0
  );

  if (envUrl) {
    const targetUrl = normalizeApiUrl(envUrl);
    const matched = entries.find(([host]) => normalizeApiUrl(host) === targetUrl);
    if (!matched) {
      throw new Error(
        `No token found for ${targetUrl} in ${arcrcPath}. Set PHABRICATOR_TOKEN or run arc install-certificate.`
      );
    }
    return { apiUrl: targetUrl, token: matched[1].token!.trim(), ...tls };
  }

  if (entries.length === 0) {
    throw new Error(
      `No host tokens found in ${arcrcPath}. Run arc install-certificate or set PHABRICATOR_URL and PHABRICATOR_TOKEN.`
    );
  }

  if (entries.length > 1) {
    const hosts = entries.map(([host]) => normalizeApiUrl(host)).join(", ");
    throw new Error(
      `Multiple Phabricator hosts found in ${arcrcPath} (${hosts}). Set PHABRICATOR_URL to choose one.`
    );
  }

  const [host, hostConfig] = entries[0];
  return {
    apiUrl: normalizeApiUrl(host),
    token: hostConfig.token!.trim(),
    ...tls,
  };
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

  function assertNotExpired(validTo: string, validToMs: number) {
    if (Number.isFinite(validToMs) && nowFn() > validToMs) {
      throw new Error(
        `Phabricator client certificate expired at ${validTo}. Refresh your cert (e.g. run pkictl) and retry.`
      );
    }
  }

  function getAgent(): https.Agent {
    const parts = [fs.statSync(certPath).mtimeMs, fs.statSync(keyPath).mtimeMs];
    if (caPath) {
      parts.push(fs.statSync(caPath).mtimeMs);
    }
    const sig = parts.join(":");

    if (cachedAgent && sig === cachedSig) {
      assertNotExpired(cachedValidTo, cachedValidToMs);
      return cachedAgent;
    }

    const cert = fs.readFileSync(certPath);
    const key = fs.readFileSync(keyPath);
    const ca = caPath ? fs.readFileSync(caPath) : undefined;
    const validTo = new X509Certificate(cert).validTo;
    const validToMs = Date.parse(validTo);
    assertNotExpired(validTo, validToMs);

    if (cachedAgent) {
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

function httpsPostForm(
  url: string,
  bodyString: string,
  agent: https.Agent
): Promise<{ status: number; location?: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(bodyString),
        },
        agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            location:
              typeof res.headers.location === "string"
                ? res.headers.location
                : undefined,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.write(bodyString);
    req.end();
  });
}

export function createConduitClient(
  config: ConduitConfig,
  fetchImpl?: typeof fetch
) {
  const apiUrl = normalizeApiUrl(config.apiUrl);
  const token = config.token.trim();
  if (!token) {
    throw new Error("Phabricator token cannot be empty");
  }
  const agentProvider =
    !fetchImpl && config.certPath && config.keyPath
      ? createMtlsAgentProvider(config.certPath, config.keyPath, config.caPath)
      : undefined;

  async function call<T>(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    const body = new URLSearchParams();
    body.set("params", JSON.stringify({ __conduit__: { token }, ...params }));
    body.set("output", "json");
    const targetUrl = `${apiUrl}${method}`;

    let status: number;
    let location: string | undefined;
    let rawText: string;

    if (agentProvider) {
      try {
        const res = await httpsPostForm(
          targetUrl,
          body.toString(),
          agentProvider.getAgent()
        );
        status = res.status;
        location = res.location;
        rawText = res.body;
      } catch (err) {
        const msg = (err instanceof Error ? err.message : String(err)).replaceAll(
          token,
          "[REDACTED]"
        );
        if (/cert|tls|expired|handshake|alert/i.test(msg)) {
          throw new Error(
            `Phabricator TLS request failed (${msg}). Refresh your client certificate and retry.`
          );
        }
        throw new Error(`Conduit ${method} request failed: ${msg}`);
      }
    } else {
      const doFetch = fetchImpl ?? fetch;
      const response = await doFetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        redirect: "manual",
      });
      status = response.status;
      location = response.headers.get("location") ?? undefined;
      rawText = await response.text();
    }

    if (status >= 300 && status < 400) {
      let locHint = "";
      if (location) {
        try {
          const u = new URL(location, targetUrl);
          locHint = ` (redirected to ${u.origin}${u.pathname})`;
        } catch {
          locHint = "";
        }
      }
      throw new Error(
        `Conduit ${method} failed with HTTP ${status}${locHint}. Check mTLS client certificate in ~/.arcrc and VPN connection.`
      );
    }

    if (status < 200 || status >= 300) {
      throw new Error(`Conduit ${method} failed with HTTP ${status}`);
    }

    let payload: ConduitEnvelope<T>;
    try {
      payload = JSON.parse(rawText) as ConduitEnvelope<T>;
    } catch {
      throw new Error(
        `Conduit ${method} returned non-JSON response (HTTP ${status}). Check VPN connection and mTLS client certificate in ~/.arcrc.`
      );
    }

    if (payload.error_code) {
      const info = (payload.error_info ?? "Unknown Conduit error").replaceAll(
        token,
        "[REDACTED]"
      );
      throw new Error(`Conduit ${method} error (${payload.error_code}): ${info}`);
    }

    return payload.result as T;
  }

  async function getTask(id: string) {
    const numId = parsePhabId(id, "T");
    const tasks = await call<SearchResult<{ id: number; phid: string }>>(
      "maniphest.search",
      {
        constraints: { ids: [numId] },
        attachments: { subscribers: true, projects: true, columns: true },
      }
    );

    const task = tasks.data[0];
    if (!task) {
      throw new Error(`Task T${numId} not found`);
    }

    const transactions = await call<SearchResult>("transaction.search", {
      objectIdentifier: task.phid,
    });

    return { task, comments: transactions.data };
  }

  async function searchTasks(options: {
    query?: string;
    statuses?: string[];
    limit?: number;
  }) {
    const constraints: Record<string, unknown> = {};
    if (options.query?.trim()) {
      constraints.query = options.query.trim();
    }
    if (options.statuses && options.statuses.length > 0) {
      constraints.statuses = options.statuses;
    }
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 10), 1), 50);

    return call<SearchResult>("maniphest.search", { constraints, limit });
  }

  async function getDiff(id: string, includeRawDiff: boolean = true) {
    const numId = parsePhabId(id, "D");
    const revisions = await call<
      SearchResult<{
        id: number;
        phid: string;
        fields?: { diffPHID?: string };
      }>
    >("differential.revision.search", {
      constraints: { ids: [numId] },
      attachments: { reviewers: true, projects: true },
    });

    const revision = revisions.data[0];
    if (!revision) {
      throw new Error(`Revision D${numId} not found`);
    }

    const transactions = await call<SearchResult>("transaction.search", {
      objectIdentifier: revision.phid,
    });

    let diffId: number | null = null;
    let rawDiff: string | null = null;
    const diffPHID = revision.fields?.diffPHID;
    if (includeRawDiff && diffPHID) {
      // differential.getrawdiff requires the numeric diff ID, not the revision ID (Dxxxx).
      const diffs = await call<SearchResult<{ id: number; phid: string }>>(
        "differential.diff.search",
        { constraints: { phids: [diffPHID] } }
      );
      const foundId = diffs.data[0]?.id;
      if (typeof foundId === "number") {
        diffId = foundId;
        rawDiff = await call<string>("differential.getrawdiff", {
          diffID: diffId,
        });
      }
    }

    return { revision, diffId, comments: transactions.data, rawDiff };
  }

  async function createTask(
    options: CreateTaskOptions
  ): Promise<CreateTaskResult> {
    const title = options.title.trim();
    const description = options.description.trim();
    if (!title) {
      throw new Error("Task title cannot be empty");
    }
    if (!description) {
      throw new Error("Task description cannot be empty");
    }

    const baseUrl = apiUrl.replace(/\/api\/$/, "");

    if (!options.allowDuplicate) {
      const existing = await searchTasks({
        query: title,
        statuses: ["open"],
        limit: 10,
      });
      const matched = existing.data.find((item) => {
        const fields = item.fields as { name?: unknown } | undefined;
        return (
          typeof fields?.name === "string" &&
          fields.name.trim().toLowerCase() === title.toLowerCase()
        );
      }) as
        | { id?: unknown; phid?: unknown; fields?: { name?: unknown } }
        | undefined;

      if (typeof matched?.id === "number") {
        return {
          created: false,
          duplicateFound: true,
          id: matched.id,
          taskId: `T${matched.id}`,
          phid: typeof matched.phid === "string" ? matched.phid : null,
          title:
            typeof matched.fields?.name === "string"
              ? matched.fields.name
              : title,
          uri: `${baseUrl}/T${matched.id}`,
        };
      }
    }

    const transactions: Array<{ type: string; value: unknown }> = [
      { type: "title", value: title },
      { type: "description", value: description },
    ];
    if (options.priority?.trim()) {
      transactions.push({ type: "priority", value: options.priority.trim() });
    }
    if (options.ownerPhid?.trim()) {
      transactions.push({ type: "owner", value: options.ownerPhid.trim() });
    }
    if (options.projectPhids && options.projectPhids.length > 0) {
      const cleaned = options.projectPhids.map((p) => p.trim()).filter(Boolean);
      if (cleaned.length > 0) {
        transactions.push({ type: "projects.add", value: cleaned });
      }
    }
    if (options.parentPhid?.trim()) {
      transactions.push({ type: "parent", value: options.parentPhid.trim() });
    }

    const result = await call<{
      object?: { id?: number; phid?: string };
    }>("maniphest.edit", { transactions });

    const createdId = result?.object?.id;
    if (typeof createdId !== "number" || !Number.isSafeInteger(createdId)) {
      throw new Error("Conduit maniphest.edit returned no task ID");
    }

    return {
      created: true,
      duplicateFound: false,
      id: createdId,
      taskId: `T${createdId}`,
      phid: typeof result.object?.phid === "string" ? result.object.phid : null,
      title,
      uri: `${baseUrl}/T${createdId}`,
    };
  }

  function close() {
    agentProvider?.destroy();
  }

  return { call, getTask, searchTasks, getDiff, createTask, close };
}
