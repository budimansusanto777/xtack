import type { HttpFetchFn } from "./auth.js";
import { assertProjectId, googleJsonRequest } from "./auth.js";

const BQ_BASE_URL = "https://bigquery.googleapis.com/bigquery/v2";
const TIB_BYTES = 1024 ** 4;
const ON_DEMAND_USD_PER_TIB = 5;
export const DEFAULT_CONFIRM_BYTES = 100 * 1024 ** 3; // 100 GiB scan confirmation gate
export const MAX_RETURN_ROWS = 1000;

const DATASET_ID_RE = /^[A-Za-z0-9_]{1,1024}$/;
const TABLE_ID_RE = /^[A-Za-z0-9_$\- ]{1,1024}$/;

const FORBIDDEN_KEYWORDS = new Set(["delete", "truncate"]);
const MUTATION_KEYWORDS = new Set([
  "create",
  "alter",
  "drop",
  "insert",
  "update",
  "merge",
  "replace",
  "grant",
  "revoke",
  "rename",
  "call",
  "export",
  "load",
  "execute",
]);

export interface SqlSafetyResult {
  safe: boolean;
  severity: "safe" | "mutation" | "forbidden";
  keywords: string[];
  reason?: string;
}

function stripSqlCommentsAndLiterals(sql: string): string {
  const out: string[] = [];
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    if ((ch === "-" && next === "-") || ch === "#") {
      while (i < n && sql[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) {
        out.push(" ");
        i += 1;
      }
      if (i < n) {
        out.push(" ", " ");
        i += 2;
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < n) {
        if (sql[i] === "\\" && i + 1 < n) {
          out.push(" ", " ");
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          out.push(quote);
          i += 1;
          break;
        }
        out.push(" ");
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

export function checkSqlSafety(sql: string): SqlSafetyResult {
  const trimmed = sql.trim();
  if (!trimmed) {
    return {
      safe: false,
      severity: "forbidden",
      keywords: [],
      reason: "SQL query is empty.",
    };
  }

  const stripped = stripSqlCommentsAndLiterals(trimmed);
  const statements = stripped
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

  if (statements.length === 0) {
    return {
      safe: false,
      severity: "forbidden",
      keywords: [],
      reason: "SQL query contains only comments or whitespace.",
    };
  }

  let severity: "safe" | "mutation" | "forbidden" = "safe";
  const keywords: string[] = [];
  const seen = new Set<string>();

  for (const stmt of statements) {
    const m = stmt.match(/[A-Za-z_][A-Za-z0-9_]*/);
    const kw = m ? m[0].toLowerCase() : "";
    if (!kw) continue;
    if (FORBIDDEN_KEYWORDS.has(kw)) {
      severity = "forbidden";
      if (!seen.has(kw)) {
        seen.add(kw);
        keywords.push(kw);
      }
    } else if (MUTATION_KEYWORDS.has(kw)) {
      if (severity !== "forbidden") {
        severity = "mutation";
      }
      if (!seen.has(kw)) {
        seen.add(kw);
        keywords.push(kw);
      }
    }
  }

  if (severity === "safe") {
    return { safe: true, severity: "safe", keywords: [] };
  }

  return {
    safe: false,
    severity,
    keywords,
    reason: `Read-only BigQuery policy refused ${severity} SQL operation(s): ${keywords
      .map((k) => k.toUpperCase())
      .join(", ")}.`,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${idx === 0 ? value : value.toFixed(2)} ${units[idx]}`;
}

function assertDatasetId(datasetId: string): string {
  const trimmed = datasetId.trim();
  if (!DATASET_ID_RE.test(trimmed)) {
    throw new Error(`Invalid BigQuery dataset ID: "${trimmed.slice(0, 80)}"`);
  }
  return trimmed;
}

function assertTableId(tableId: string): string {
  const trimmed = tableId.trim();
  if (!TABLE_ID_RE.test(trimmed)) {
    throw new Error(`Invalid BigQuery table ID: "${trimmed.slice(0, 80)}"`);
  }
  return trimmed;
}

interface BqField {
  name?: string;
  type?: string;
  mode?: string;
  description?: string;
  fields?: BqField[];
}

function mapSchemaFields(fields: BqField[] | undefined): Array<Record<string, unknown>> {
  if (!Array.isArray(fields)) return [];
  return fields.map((f) => ({
    name: f.name ?? "",
    type: f.type ?? "",
    mode: f.mode ?? "NULLABLE",
    ...(f.description ? { description: f.description } : {}),
    ...(Array.isArray(f.fields) && f.fields.length > 0
      ? { fields: mapSchemaFields(f.fields) }
      : {}),
  }));
}

function decodeRow(
  row: { f?: Array<{ v?: unknown }> },
  fields: BqField[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const cells = row.f ?? [];
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    const name = field?.name || `col_${i}`;
    out[name] = decodeCell(cells[i]?.v, field);
  }
  return out;
}

function decodeCell(val: unknown, field?: BqField): unknown {
  if (val === null || val === undefined) return null;
  if (field?.mode === "REPEATED" && Array.isArray(val)) {
    return val.map((item) => {
      const inner =
        item && typeof item === "object" && "v" in (item as Record<string, unknown>)
          ? (item as { v?: unknown }).v
          : item;
      return decodeCell(inner, { ...field, mode: "NULLABLE" });
    });
  }
  if (field?.type === "RECORD" || field?.type === "STRUCT") {
    if (val && typeof val === "object" && "f" in (val as Record<string, unknown>)) {
      return decodeRow(val as { f?: Array<{ v?: unknown }> }, field.fields ?? []);
    }
  }
  return val;
}

export function createBigQueryClient(options: {
  tokenProvider: {
    getAccessToken: () => Promise<{
      accessToken: string;
      quotaProjectId?: string;
      defaultProjectId?: string;
    }>;
  };
  fetchFn?: HttpFetchFn;
  env?: NodeJS.ProcessEnv;
}) {
  const fetchFn: HttpFetchFn =
    options.fetchFn ?? ((url, init) => fetch(url, init));
  const env = options.env ?? process.env;

  async function resolveProject(projectId?: string): Promise<string> {
    if (projectId?.trim()) {
      return assertProjectId(projectId);
    }
    const auth = await options.tokenProvider.getAccessToken();
    if (auth.defaultProjectId) {
      return assertProjectId(auth.defaultProjectId);
    }
    throw new Error(
      "Missing project_id. Pass project_id explicitly or set GOOGLE_CLOUD_PROJECT."
    );
  }

  function resolveConfirmThresholdBytes(overrideBytes?: number): number {
    if (typeof overrideBytes === "number" && Number.isFinite(overrideBytes) && overrideBytes > 0) {
      return Math.floor(overrideBytes);
    }
    const envRaw = env.BQ_CONFIRM_BYTES?.trim() || env.BQ_MAX_BYTES_BILLED?.trim();
    if (envRaw) {
      const parsed = Number(envRaw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.floor(parsed);
      }
    }
    return DEFAULT_CONFIRM_BYTES;
  }

  async function listDatasets(projectId?: string, maxResults = 100) {
    const project = await resolveProject(projectId);
    const url = new URL(`${BQ_BASE_URL}/projects/${encodeURIComponent(project)}/datasets`);
    url.searchParams.set("maxResults", String(Math.min(500, Math.max(1, maxResults))));
    const data = await googleJsonRequest<{
      datasets?: Array<{ datasetReference?: { datasetId?: string }; location?: string }>;
    }>(fetchFn, options.tokenProvider, url.toString());
    return {
      projectId: project,
      datasets: (data.datasets ?? []).map((d) => ({
        datasetId: d.datasetReference?.datasetId ?? "",
        location: d.location ?? null,
      })),
    };
  }

  async function listTables(projectId: string | undefined, datasetId: string, maxResults = 100) {
    const project = await resolveProject(projectId);
    const dataset = assertDatasetId(datasetId);
    const url = new URL(
      `${BQ_BASE_URL}/projects/${encodeURIComponent(project)}/datasets/${encodeURIComponent(
        dataset
      )}/tables`
    );
    url.searchParams.set("maxResults", String(Math.min(500, Math.max(1, maxResults))));
    const data = await googleJsonRequest<{
      tables?: Array<{
        tableReference?: { tableId?: string };
        type?: string;
        timePartitioning?: { type?: string; field?: string };
      }>;
    }>(fetchFn, options.tokenProvider, url.toString());
    return {
      projectId: project,
      datasetId: dataset,
      tables: (data.tables ?? []).map((t) => ({
        tableId: t.tableReference?.tableId ?? "",
        type: t.type ?? "TABLE",
        timePartitioning: t.timePartitioning ?? null,
      })),
    };
  }

  async function getTable(projectId: string | undefined, datasetId: string, tableId: string) {
    const project = await resolveProject(projectId);
    const dataset = assertDatasetId(datasetId);
    const table = assertTableId(tableId);
    const url = `${BQ_BASE_URL}/projects/${encodeURIComponent(
      project
    )}/datasets/${encodeURIComponent(dataset)}/tables/${encodeURIComponent(table)}`;
    const data = await googleJsonRequest<{
      id?: string;
      type?: string;
      location?: string;
      description?: string;
      numRows?: string;
      numBytes?: string;
      timePartitioning?: Record<string, unknown>;
      clustering?: { fields?: string[] };
      schema?: { fields?: BqField[] };
    }>(fetchFn, options.tokenProvider, url);

    const numBytes = Number(data.numBytes ?? 0);
    return {
      id: data.id ?? `${project}:${dataset}.${table}`,
      type: data.type ?? "TABLE",
      location: data.location ?? null,
      description: data.description ?? null,
      numRows: data.numRows ?? null,
      numBytes: Number.isFinite(numBytes) ? numBytes : null,
      sizeHuman: Number.isFinite(numBytes) ? formatBytes(numBytes) : null,
      timePartitioning: data.timePartitioning ?? null,
      clusteringFields: data.clustering?.fields ?? [],
      schema: mapSchemaFields(data.schema?.fields),
    };
  }

  async function dryRun(params: {
    sql: string;
    projectId?: string;
    location?: string;
  }) {
    const safety = checkSqlSafety(params.sql);
    if (!safety.safe) {
      throw new Error(safety.reason);
    }
    const project = await resolveProject(params.projectId);
    const url = `${BQ_BASE_URL}/projects/${encodeURIComponent(project)}/queries`;
    const res = await googleJsonRequest<{
      totalBytesProcessed?: string;
      cacheHit?: boolean;
      schema?: { fields?: BqField[] };
      jobReference?: { location?: string };
    }>(fetchFn, options.tokenProvider, url, {
      method: "POST",
      body: {
        query: params.sql,
        useLegacySql: false,
        dryRun: true,
        ...(params.location ? { location: params.location } : {}),
      },
    });

    const bytes = Number(res.totalBytesProcessed ?? 0);
    const totalBytesProcessed = Number.isFinite(bytes) ? bytes : 0;
    const estimatedCostUsd = Number(
      ((totalBytesProcessed / TIB_BYTES) * ON_DEMAND_USD_PER_TIB).toFixed(6)
    );

    return {
      valid: true,
      projectId: project,
      location: res.jobReference?.location ?? params.location ?? null,
      totalBytesProcessed,
      totalBytesHuman: formatBytes(totalBytesProcessed),
      estimatedCostUsd,
      cacheHit: Boolean(res.cacheHit),
      schema: mapSchemaFields(res.schema?.fields),
    };
  }

  async function query(params: {
    sql: string;
    projectId?: string;
    location?: string;
    maxResults?: number;
    maxBytesBilled?: number;
    confirmLargeScan?: boolean;
  }) {
    const safety = checkSqlSafety(params.sql);
    if (!safety.safe) {
      throw new Error(safety.reason);
    }

    const dry = await dryRun({
      sql: params.sql,
      projectId: params.projectId,
      location: params.location,
    });
    const thresholdBytes = resolveConfirmThresholdBytes(params.maxBytesBilled);

    if (dry.totalBytesProcessed > thresholdBytes && !params.confirmLargeScan) {
      return {
        executed: false,
        requiresConfirmation: true,
        reason: `Dry-run estimates ${dry.totalBytesHuman} (~$${dry.estimatedCostUsd} USD), which exceeds the ${formatBytes(
          thresholdBytes
        )} limit. Ask the user for explicit confirmation, then re-run with confirm_large_scan: true (and max_bytes_billed if raising the cap).`,
        dryRun: dry,
      };
    }

    // Server-side safety net: always send maximumBytesBilled so BigQuery aborts runaway scans.
    const effectiveMaxBytesBilled = Math.max(
      thresholdBytes,
      params.confirmLargeScan ? dry.totalBytesProcessed : thresholdBytes
    );
    const maxResults = Math.min(MAX_RETURN_ROWS, Math.max(1, params.maxResults ?? 100));
    const url = `${BQ_BASE_URL}/projects/${encodeURIComponent(dry.projectId)}/queries`;

    const res = await googleJsonRequest<{
      jobComplete?: boolean;
      jobReference?: { jobId?: string; location?: string };
      schema?: { fields?: BqField[] };
      rows?: Array<{ f?: Array<{ v?: unknown }> }>;
      totalRows?: string;
      totalBytesProcessed?: string;
      cacheHit?: boolean;
    }>(fetchFn, options.tokenProvider, url, {
      method: "POST",
      body: {
        query: params.sql,
        useLegacySql: false,
        maxResults,
        maximumBytesBilled: String(effectiveMaxBytesBilled),
        timeoutMs: 30_000,
        ...(params.location ? { location: params.location } : {}),
      },
    });

    if (res.jobComplete === false) {
      throw new Error(
        `BigQuery job ${res.jobReference?.jobId ?? "(unknown)"} did not complete within 30s. Narrow the query or add partition filters.`
      );
    }

    const fields = res.schema?.fields ?? [];
    const rows = (res.rows ?? []).map((r) => decodeRow(r, fields));
    const totalBytesProcessed = Number(res.totalBytesProcessed ?? dry.totalBytesProcessed);

    return {
      executed: true,
      projectId: dry.projectId,
      jobId: res.jobReference?.jobId ?? null,
      location: res.jobReference?.location ?? dry.location,
      totalRows: res.totalRows ?? String(rows.length),
      returnedRows: rows.length,
      truncated: Number(res.totalRows ?? rows.length) > rows.length,
      totalBytesProcessed,
      totalBytesHuman: formatBytes(totalBytesProcessed),
      estimatedCostUsd: dry.estimatedCostUsd,
      cacheHit: Boolean(res.cacheHit),
      schema: mapSchemaFields(fields),
      rows,
    };
  }

  return {
    listDatasets,
    listTables,
    getTable,
    dryRun,
    query,
  };
}
