import { createHmac, randomBytes, timingSafeEqual, X509Certificate } from "node:crypto";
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
  confirmToken?: string;
}

export interface CreateTaskPreview {
  created: false;
  preview: true;
  duplicateFound: boolean;
  duplicate: CreateTaskResult | null;
  task: {
    title: string;
    description: string;
    priority: string | null;
    ownerPhid: string | null;
    projectPhids: string[];
    parentPhid: string | null;
    allowDuplicate: boolean;
  };
  confirmToken: string | null;
  message: string;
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

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_TRANSACTION_PAGES = 10;
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_RAW_DIFF_CHARS = 200_000;

export function normalizeApiUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("Phabricator URL cannot be empty");
  }
  let protocol: string;
  try {
    protocol = new URL(trimmed).protocol;
  } catch {
    throw new Error(`Invalid Phabricator URL: "${trimmed}"`);
  }
  if (protocol !== "https:") {
    throw new Error(
      `Phabricator URL must use https:// (got ${protocol}); refusing to send the Conduit token in cleartext.`
    );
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

// Same logic as createMtlsAgentProvider in mcp/grafana/src/grafana.ts (only the error text differs).
// Each MCP package builds and ships on its own (no shared package), so this is duplicated on purpose; apply fixes to both copies.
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

// Same timeout/size-cap handling as defaultHttpsRequest in mcp/grafana/src/grafana.ts.
// Each MCP package builds and ships on its own (no shared package), so this is duplicated on purpose; apply fixes to both copies.
export function httpsPostForm(
  url: string,
  bodyString: string,
  agent: https.Agent,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxBytes = MAX_RESPONSE_BYTES
): Promise<{ status: number; location?: string; body: string }> {
  return new Promise((resolve, reject) => {
    // Overall deadline for the whole exchange, including slow-drip body reads.
    const timer = setTimeout(() => {
      fail(new Error(`request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    function fail(err: Error) {
      clearTimeout(timer);
      reject(err);
      req.destroy(err);
    }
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
        let received = 0;
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxBytes) {
            fail(new Error(`response exceeded ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", fail);
        res.on("end", () => {
          clearTimeout(timer);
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
    req.on("error", fail);
    req.write(bodyString);
    req.end();
  });
}

async function readCappedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`response exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface DiffFileSummary {
  path: string;
  additions: number;
  deletions: number;
  binary?: boolean;
}

interface ParsedDiffSection {
  path: string;
  oldPath: string;
  additions: number;
  deletions: number;
  binary: boolean;
  text: string;
}

function stripDiffPrefix(rawPath: string): string {
  return rawPath.trim().replace(/^(?:a|b)\//, "").replace(/^\.\//, "");
}

function parseUnifiedDiffSections(rawDiff: string): ParsedDiffSection[] {
  const text = String(rawDiff || "");
  if (!text.trim()) return [];
  const lines = text.split(/\r?\n/);
  const chunks: string[][] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (line.startsWith("diff --git ") && current.length > 0) {
      chunks.push(current);
      current = [line];
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) chunks.push(current);

  return chunks.map((chunkLines) => {
    let oldPath = "";
    let newPath = "";
    let additions = 0;
    let deletions = 0;
    let binary = false;
    let inHunk = false;

    for (const line of chunkLines) {
      if (line.startsWith("diff --git ")) {
        const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
        if (match) {
          oldPath = match[1];
          newPath = match[2];
        }
        inHunk = false;
      } else if (line.startsWith("--- ")) {
        const p = line.slice(4).trim();
        if (p !== "/dev/null") oldPath = stripDiffPrefix(p);
      } else if (line.startsWith("+++ ")) {
        const p = line.slice(4).trim();
        newPath = p === "/dev/null" ? "" : stripDiffPrefix(p);
      } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        binary = true;
      } else if (line.startsWith("@@ ")) {
        inHunk = true;
      } else if (inHunk) {
        if (line.startsWith("+") && !line.startsWith("+++ ")) additions++;
        else if (line.startsWith("-") && !line.startsWith("--- ")) deletions++;
      }
    }

    const filePath = newPath || oldPath || "(unknown)";
    return {
      path: filePath,
      oldPath: oldPath || filePath,
      additions,
      deletions,
      binary,
      text: chunkLines.join("\n"),
    };
  });
}

/**
 * Summarize a unified rawDiff into per-file path and +/- line counts.
 */
export function summarizeRawDiff(rawDiff: string): DiffFileSummary[] {
  return parseUnifiedDiffSections(rawDiff).map((s) => ({
    path: s.path,
    additions: s.additions,
    deletions: s.deletions,
    ...(s.binary ? { binary: true } : {}),
  }));
}

/**
 * Filter a unified rawDiff to only sections matching the requested file paths.
 */
export function filterRawDiffByFiles(
  rawDiff: string,
  requestedFiles: string[]
): { rawDiff: string; matchedFiles: string[] } {
  const wanted = new Set(
    requestedFiles.map((f) => stripDiffPrefix(String(f || ""))).filter(Boolean)
  );
  if (wanted.size === 0) {
    return { rawDiff, matchedFiles: [] };
  }
  const sections = parseUnifiedDiffSections(rawDiff).filter(
    (s) => wanted.has(s.path) || wanted.has(s.oldPath)
  );
  return {
    rawDiff: sections.map((s) => s.text).join("\n"),
    matchedFiles: sections.map((s) => s.path),
  };
}

/** Caps a raw diff at MAX_RAW_DIFF_CHARS, reporting the original length when cut. */
function capRawDiff(rawDiff: string | null): {
  rawDiff: string | null;
  rawDiffTruncated?: true;
  rawDiffOriginalLength?: number;
} {
  if (rawDiff === null || rawDiff.length <= MAX_RAW_DIFF_CHARS) {
    return { rawDiff };
  }
  return {
    rawDiff: rawDiff.slice(0, MAX_RAW_DIFF_CHARS),
    rawDiffTruncated: true,
    rawDiffOriginalLength: rawDiff.length,
  };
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
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = response.status;
      location = response.headers.get("location") ?? undefined;
      try {
        rawText = await readCappedText(response, MAX_RESPONSE_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Conduit ${method} request failed: ${msg}`);
      }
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

  // Per-client random secret: confirm tokens are only valid within this server process.
  const confirmSecret = randomBytes(32);
  // Nonces of confirm tokens already spent; each token creates at most one task.
  const consumedConfirmNonces = new Set<string>();

  async function searchAllTransactions(objectIdentifier: string) {
    const data: Array<Record<string, unknown>> = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_TRANSACTION_PAGES; page++) {
      const res = await call<SearchResult>("transaction.search", {
        objectIdentifier,
        ...(after ? { after } : {}),
      });
      data.push(...res.data);
      const next = res.cursor?.after;
      if (typeof next !== "string" && typeof next !== "number") {
        return { data, truncated: false };
      }
      after = String(next);
    }
    return { data, truncated: true };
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

    const transactions = await searchAllTransactions(task.phid);

    return {
      task,
      comments: transactions.data,
      commentsTruncated: transactions.truncated,
    };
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

  async function getDiff(
    id: string,
    includeRawDiff: boolean = true,
    diffOptions: { summaryOnly?: boolean; files?: string[] } = {}
  ) {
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

    const transactions = await searchAllTransactions(revision.phid);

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

    const requestedFiles = Array.isArray(diffOptions.files)
      ? diffOptions.files.map((f) => String(f || "").trim()).filter(Boolean)
      : [];
    if (rawDiff && requestedFiles.length > 0) {
      const filtered = filterRawDiffByFiles(rawDiff, requestedFiles);
      const capped = capRawDiff(filtered.rawDiff);
      return {
        revision,
        diffId,
        comments: transactions.data,
        commentsTruncated: transactions.truncated,
        rawDiff: capped.rawDiff,
        rawDiffTruncated: capped.rawDiffTruncated,
        rawDiffOriginalLength: capped.rawDiffOriginalLength,
        matchedFiles: filtered.matchedFiles,
      };
    }

    if (rawDiff && diffOptions.summaryOnly) {
      const fileSummary = summarizeRawDiff(rawDiff);
      return {
        revision,
        diffId,
        comments: transactions.data,
        commentsTruncated: transactions.truncated,
        rawDiff: null,
        fileSummary,
        totalFiles: fileSummary.length,
      };
    }

    const capped = capRawDiff(rawDiff);
    return {
      revision,
      diffId,
      comments: transactions.data,
      commentsTruncated: transactions.truncated,
      rawDiff: capped.rawDiff,
      rawDiffTruncated: capped.rawDiffTruncated,
      rawDiffOriginalLength: capped.rawDiffOriginalLength,
    };
  }

  function signPayload(nonce: string, task: CreateTaskPreview["task"]): string {
    return createHmac("sha256", confirmSecret)
      .update(nonce)
      .update(JSON.stringify(task))
      .digest("hex");
  }

  function issueConfirmToken(task: CreateTaskPreview["task"]): string {
    const nonce = randomBytes(16).toString("hex");
    return `${nonce}.${signPayload(nonce, task)}`;
  }

  /** Returns the token nonce when the token is bound to this exact payload, else null. */
  function verifyConfirmToken(
    token: string,
    task: CreateTaskPreview["task"]
  ): string | null {
    const match = token.trim().match(/^([0-9a-f]{32})\.([0-9a-f]{64})$/);
    if (!match) {
      return null;
    }
    const [, nonce, signature] = match;
    const a = Buffer.from(signature, "utf8");
    const b = Buffer.from(signPayload(nonce, task), "utf8");
    return a.length === b.length && timingSafeEqual(a, b) ? nonce : null;
  }

  async function findOpenDuplicate(
    title: string,
    baseUrl: string
  ): Promise<CreateTaskResult | null> {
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

    if (typeof matched?.id !== "number") {
      return null;
    }
    return {
      created: false,
      duplicateFound: true,
      id: matched.id,
      taskId: `T${matched.id}`,
      phid: typeof matched.phid === "string" ? matched.phid : null,
      title:
        typeof matched.fields?.name === "string" ? matched.fields.name : title,
      uri: `${baseUrl}/T${matched.id}`,
    };
  }

  /**
   * Two-phase create: without confirmToken returns a preview + fresh single-use token and
   * writes nothing; with an unused token bound to the exact same canonical payload, creates the task.
   */
  async function createTask(
    options: CreateTaskOptions
  ): Promise<CreateTaskResult | CreateTaskPreview> {
    const title = options.title.trim();
    const description = options.description.trim();
    if (!title) {
      throw new Error("Task title cannot be empty");
    }
    if (!description) {
      throw new Error("Task description cannot be empty");
    }

    const task: CreateTaskPreview["task"] = {
      title,
      description,
      priority: options.priority?.trim() || null,
      ownerPhid: options.ownerPhid?.trim() || null,
      projectPhids: [
        ...new Set((options.projectPhids ?? []).map((p) => p.trim()).filter(Boolean)),
      ].sort(),
      parentPhid: options.parentPhid?.trim() || null,
      allowDuplicate: options.allowDuplicate === true,
    };
    const baseUrl = apiUrl.replace(/\/api\/$/, "");

    if (options.confirmToken === undefined) {
      const duplicate = await findOpenDuplicate(title, baseUrl);
      const blocked = duplicate !== null && !task.allowDuplicate;
      return {
        created: false,
        preview: true,
        duplicateFound: duplicate !== null,
        duplicate,
        task,
        confirmToken: blocked ? null : issueConfirmToken(task),
        message: blocked
          ? `Open task ${duplicate!.taskId} already has this title; nothing created. Reuse it, or re-preview with allow_duplicate=true if the user explicitly wants a second task.`
          : "Preview only; nothing created. Show this preview to the user and, after explicit approval, call again with identical fields plus confirm_token (single use).",
      };
    }

    const nonce = verifyConfirmToken(options.confirmToken, task);
    if (nonce === null) {
      throw new Error(
        "confirm_token does not match this exact task payload (or the server restarted). Nothing created. Call phab_create_task without confirm_token to get a fresh preview."
      );
    }
    if (consumedConfirmNonces.has(nonce)) {
      throw new Error(
        "confirm_token was already used; nothing was created by this call. Each confirm_token is single-use: check whether the earlier call already created the task, then call phab_create_task without confirm_token to get a fresh preview."
      );
    }
    // Consume before any await so concurrent calls with the same token cannot both create.
    consumedConfirmNonces.add(nonce);

    if (!task.allowDuplicate) {
      const duplicate = await findOpenDuplicate(title, baseUrl);
      if (duplicate) {
        return duplicate;
      }
    }

    const transactions: Array<{ type: string; value: unknown }> = [
      { type: "title", value: title },
      { type: "description", value: description },
    ];
    if (task.priority) {
      transactions.push({ type: "priority", value: task.priority });
    }
    if (task.ownerPhid) {
      transactions.push({ type: "owner", value: task.ownerPhid });
    }
    if (task.projectPhids.length > 0) {
      transactions.push({ type: "projects.add", value: task.projectPhids });
    }
    if (task.parentPhid) {
      transactions.push({ type: "parent", value: task.parentPhid });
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
