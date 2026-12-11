import { createSign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const EXPIRY_BUFFER_MS = 60_000;
const TOKEN_REQUEST_TIMEOUT_MS = 30_000;
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const PROJECT_ID_RE = /^[a-z][a-z0-9.:-]{3,62}[a-z0-9]$/;

export function assertProjectId(projectId: string): string {
  const trimmed = projectId.trim();
  if (!PROJECT_ID_RE.test(trimmed)) {
    throw new Error(`Invalid GCP project ID: "${trimmed.slice(0, 80)}"`);
  }
  return trimmed;
}

/** Reads a response body, aborting once it exceeds maxBytes instead of buffering it all. */
export async function readCappedText(
  res: HttpFetchResponse,
  maxBytes: number = MAX_RESPONSE_BYTES
): Promise<string> {
  if (!res.body) {
    // Injected fetch fakes may not expose a stream; still refuse oversized text.
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Google API response exceeded ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`Google API response exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function googleJsonRequest<T>(
  fetchFn: HttpFetchFn,
  tokenProvider: {
    getAccessToken: () => Promise<{
      accessToken: string;
      quotaProjectId?: string;
      defaultProjectId?: string;
    }>;
  },
  url: string,
  options: { method?: string; body?: unknown; timeoutMs?: number } = {}
): Promise<T> {
  const { accessToken, quotaProjectId } = await tokenProvider.getAccessToken();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };
  if (quotaProjectId) {
    headers["X-Goog-User-Project"] = quotaProjectId;
  }
  let bodyStr: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    bodyStr = JSON.stringify(options.body);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
  try {
    const res = await fetchFn(url, {
      method: options.method ?? "GET",
      headers,
      ...(bodyStr !== undefined ? { body: bodyStr } : {}),
      signal: controller.signal,
    });
    const text = await readCappedText(res);
    if (!res.ok) {
      let msg = text.slice(0, 500);
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } };
        if (parsed?.error?.message) {
          msg = parsed.error.message;
        }
      } catch {
        // Keep trimmed raw text when error body is not JSON.
      }
      let hint = "";
      if (res.status === 403) {
        hint =
          " (Check VPN / VPC-SC perimeter access and required read-only IAM roles such as roles/logging.viewer, roles/monitoring.viewer, roles/bigquery.jobUser + roles/bigquery.dataViewer, or roles/cloudsql.viewer.)";
      } else if (res.status === 429) {
        hint =
          " (Rate limited; do not retry immediately. Narrow the time window, add label filters, or aggregate with sum by / reducer.)";
      }
      throw new Error(`Google API error (${res.status} ${res.statusText}): ${msg}${hint}`);
    }
    return (text.trim() ? JSON.parse(text) : {}) as T;
  } finally {
    clearTimeout(timer);
  }
}

export interface AuthorizedUserAdc {
  type: "authorized_user";
  client_id: string;
  client_secret: string;
  refresh_token: string;
  quota_project_id?: string;
}

export interface ServiceAccountAdc {
  type: "service_account";
  client_email: string;
  private_key: string;
  token_uri?: string;
  project_id?: string;
}

export type AdcCredentialData = AuthorizedUserAdc | ServiceAccountAdc;

export interface GcpAuthSummary {
  configured: boolean;
  source: "access_token" | "service_account" | "authorized_user" | null;
  credentialPath: string | null;
  account: string | null;
  projectId: string | null;
  error: string | null;
}

export interface HttpFetchResponse {
  ok: boolean;
  status: number;
  statusText: string;
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export type HttpFetchFn = (input: string, init?: RequestInit) => Promise<HttpFetchResponse>;

export function resolveAdcFilePath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): { path: string; source: "env" | "adc" } | null {
  const gac = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (gac) {
    return { path: gac, source: "env" };
  }
  const cloudsdkDir =
    env.CLOUDSDK_CONFIG?.trim() || path.join(homeDir, ".config", "gcloud");
  const defaultAdc = path.join(cloudsdkDir, "application_default_credentials.json");
  if (fs.existsSync(defaultAdc)) {
    return { path: defaultAdc, source: "adc" };
  }
  return null;
}

export function loadAdcCredentials(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): { data: AdcCredentialData; filePath: string } {
  const loc = resolveAdcFilePath(env, homeDir);
  if (!loc) {
    throw new Error(
      "Missing Google Cloud credentials. Install gcloud and run `gcloud auth application-default login`, or set GOOGLE_APPLICATION_CREDENTIALS to a service account JSON file."
    );
  }
  if (!fs.existsSync(loc.path)) {
    throw new Error(`Google credentials file not found: ${loc.path}`);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(loc.path, "utf8")) as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse Google credentials JSON (${loc.path}): ${msg}`);
  }

  if (parsed.type === "authorized_user") {
    if (
      typeof parsed.client_id !== "string" ||
      typeof parsed.client_secret !== "string" ||
      typeof parsed.refresh_token !== "string"
    ) {
      throw new Error(`Invalid authorized_user ADC file: ${loc.path}`);
    }
    return {
      filePath: loc.path,
      data: {
        type: "authorized_user",
        client_id: parsed.client_id,
        client_secret: parsed.client_secret,
        refresh_token: parsed.refresh_token,
        quota_project_id:
          typeof parsed.quota_project_id === "string"
            ? parsed.quota_project_id
            : undefined,
      },
    };
  }

  if (parsed.type === "service_account") {
    if (
      typeof parsed.client_email !== "string" ||
      typeof parsed.private_key !== "string"
    ) {
      throw new Error(`Invalid service_account credentials file: ${loc.path}`);
    }
    return {
      filePath: loc.path,
      data: {
        type: "service_account",
        client_email: parsed.client_email,
        private_key: parsed.private_key,
        token_uri:
          typeof parsed.token_uri === "string" ? parsed.token_uri : TOKEN_URL,
        project_id:
          typeof parsed.project_id === "string" ? parsed.project_id : undefined,
      },
    };
  }

  throw new Error(
    `Unsupported Google credential type "${String(parsed.type ?? "unknown")}" in ${loc.path}. Expected authorized_user or service_account.`
  );
}

export function inspectGcpAuth(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): GcpAuthSummary {
  const staticToken = env.GCP_ACCESS_TOKEN?.trim();
  const envProject =
    env.GOOGLE_CLOUD_PROJECT?.trim() || env.GCP_PROJECT?.trim() || null;

  if (staticToken) {
    return {
      configured: true,
      source: "access_token",
      credentialPath: null,
      account: "GCP_ACCESS_TOKEN",
      projectId: envProject,
      error: null,
    };
  }

  try {
    const { data, filePath } = loadAdcCredentials(env, homeDir);
    if (data.type === "service_account") {
      return {
        configured: true,
        source: "service_account",
        credentialPath: filePath,
        account: data.client_email,
        projectId: envProject || data.project_id || null,
        error: null,
      };
    }
    return {
      configured: true,
      source: "authorized_user",
      credentialPath: filePath,
      account: "ADC user session",
      projectId: envProject || data.quota_project_id || null,
      error: null,
    };
  } catch (err) {
    const loc = resolveAdcFilePath(env, homeDir);
    return {
      configured: false,
      source: null,
      credentialPath: loc?.path ?? null,
      account: null,
      projectId: envProject,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function base64Url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

export function createServiceAccountJwt(
  cred: ServiceAccountAdc,
  nowMs: number = Date.now(),
  scope: string = CLOUD_PLATFORM_SCOPE
): string {
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + 3600;
  const aud = cred.token_uri || TOKEN_URL;
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(
    JSON.stringify({
      iss: cred.client_email,
      scope,
      aud,
      iat,
      exp,
    })
  );
  const signingInput = `${header}.${claim}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(cred.private_key);
  return `${signingInput}.${base64Url(signature)}`;
}

export function createGoogleTokenProvider(options?: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  fetchFn?: HttpFetchFn;
  nowFn?: () => number;
}) {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? os.homedir();
  const fetchFn: HttpFetchFn =
    options?.fetchFn ?? ((url, init) => fetch(url, init));
  const nowFn = options?.nowFn ?? Date.now;

  let cachedToken: string | null = null;
  let expiresAtMs = 0;
  let cachedQuotaProject: string | undefined;

  async function requestToken(
    url: string,
    params: URLSearchParams
  ): Promise<{ accessToken: string; expiresInSec: number }> {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    });
    const text = await readCappedText(res);
    if (!res.ok) {
      throw new Error(`Google OAuth token error (${res.status}): ${text.slice(0, 400)}`);
    }
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error("Google OAuth token endpoint returned non-JSON response.");
    }
    if (typeof json.access_token !== "string" || !json.access_token) {
      throw new Error("Google OAuth response did not include an access_token.");
    }
    const expiresInSec =
      typeof json.expires_in === "number" && Number.isFinite(json.expires_in)
        ? json.expires_in
        : 3600;
    return { accessToken: json.access_token, expiresInSec };
  }

  async function getAccessToken(): Promise<{
    accessToken: string;
    quotaProjectId?: string;
    defaultProjectId?: string;
  }> {
    const staticToken = env.GCP_ACCESS_TOKEN?.trim();
    const defaultProjectId =
      env.GOOGLE_CLOUD_PROJECT?.trim() || env.GCP_PROJECT?.trim() || undefined;
    if (staticToken) {
      return { accessToken: staticToken, defaultProjectId };
    }

    if (cachedToken && nowFn() + EXPIRY_BUFFER_MS < expiresAtMs) {
      return {
        accessToken: cachedToken,
        quotaProjectId: cachedQuotaProject,
        defaultProjectId,
      };
    }

    const { data } = loadAdcCredentials(env, homeDir);
    if (data.type === "authorized_user") {
      const params = new URLSearchParams({
        client_id: data.client_id,
        client_secret: data.client_secret,
        refresh_token: data.refresh_token,
        grant_type: "refresh_token",
      });
      const tok = await requestToken(TOKEN_URL, params);
      cachedToken = tok.accessToken;
      expiresAtMs = nowFn() + tok.expiresInSec * 1000;
      cachedQuotaProject = data.quota_project_id;
      return {
        accessToken: cachedToken,
        quotaProjectId: cachedQuotaProject,
        defaultProjectId: defaultProjectId || data.quota_project_id,
      };
    }

    const assertion = createServiceAccountJwt(data, nowFn());
    const params = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    });
    const tok = await requestToken(data.token_uri || TOKEN_URL, params);
    cachedToken = tok.accessToken;
    expiresAtMs = nowFn() + tok.expiresInSec * 1000;
    cachedQuotaProject = undefined;
    return {
      accessToken: cachedToken,
      defaultProjectId: defaultProjectId || data.project_id,
    };
  }

  return { getAccessToken };
}
