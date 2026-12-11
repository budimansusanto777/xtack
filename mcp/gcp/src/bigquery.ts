import type { HttpFetchFn } from "./auth.js";
import { assertProjectId, googleJsonRequest } from "./auth.js";

const BQ_BASE_URL = "https://bigquery.googleapis.com/bigquery/v2";
const TIB_BYTES = 1024 ** 4;
const ON_DEMAND_USD_PER_TIB = 5;
export const DEFAULT_CONFIRM_BYTES = 20 * 1024 ** 3; // 20 GiB scan confirmation gate
export const MAX_RETURN_ROWS = 1000;
const BQ_QUERY_TIMEOUT_MS = 30_000;
// Client abort must outlive BigQuery's timeoutMs so the "did not complete" response can arrive.
const BQ_CLIENT_TIMEOUT_MS = BQ_QUERY_TIMEOUT_MS + 10_000;
const MIN_BYTES_BILLED_CAP = 1024 ** 3; // dry-run estimates miss per-table 10 MB billing minimums

const DATASET_ID_RE = /^[A-Za-z0-9_]{1,1024}$/;
const TABLE_ID_RE = /^[A-Za-z0-9_$\- ]{1,1024}$/;

// First words that are refused outright: destructive DML plus BigQuery scripting/procedural statements.
const FORBIDDEN_KEYWORDS = new Set([
  "delete",
  "truncate",
  "begin",
  "if",
  "for",
  "loop",
  "while",
  "repeat",
  "declare",
  "set",
  "assert",
  "call",
  "execute",
  "export",
  "raise",
  "return",
  "break",
  "leave",
  "continue",
  "iterate",
  "case",
]);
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
  "load",
  "undrop",
]);
const READ_ONLY_FIRST_KEYWORDS = new Set(["select", "with"]);

export interface SqlSafetyResult {
  safe: boolean;
  severity: "safe" | "mutation" | "forbidden";
  keywords: string[];
  reason?: string;
}

// Returns the index just past the closing quote, or -1 when unterminated or ambiguous.
function skipQuoted(sql: string, start: number, raw: boolean): number {
  const q = sql[start];
  const triple = q !== "`" && sql.startsWith(q.repeat(3), start);
  const close = triple ? q.repeat(3) : q;
  let i = start + close.length;
  while (i < sql.length) {
    if (sql[i] === "\\") {
      // Raw strings do not escape, but `\'` inside one is lexed inconsistently by engines: fail closed.
      if (raw) {
        if (sql[i + 1] === q) return -1;
        i += 1;
        continue;
      }
      i += 2;
      continue;
    }
    if (sql.startsWith(close, i)) return i + close.length;
    i += 1;
  }
  return -1;
}

// Replaces comments with spaces and literals/quoted identifiers with placeholders. Returns null when
// a comment, string, or identifier is unterminated or ambiguous so callers can fail closed.
function stripSqlCommentsAndLiterals(sql: string): string | null {
  const out: string[] = [];
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    if ((ch === "-" && next === "-") || ch === "#") {
      while (i < n && sql[i] !== "\n") i += 1;
      out.push(" ");
      continue;
    }

    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) return null;
      out.push(" ");
      i = end + 2;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_]/.test(sql[j])) j += 1;
      const word = sql.slice(i, j);
      if (/^(?:r|b|rb|br)$/i.test(word) && (sql[j] === "'" || sql[j] === '"')) {
        const end = skipQuoted(sql, j, /r/i.test(word));
        if (end < 0) return null;
        out.push(" '' ");
        i = end;
        continue;
      }
      out.push(word);
      i = j;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      const end = skipQuoted(sql, i, false);
      if (end < 0) return null;
      out.push(ch === "`" ? " _quoted_ident_ " : " '' ");
      i = end;
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

function refuse(
  severity: "mutation" | "forbidden",
  keywords: string[],
  reason: string
): SqlSafetyResult {
  return { safe: false, severity, keywords, reason };
}

/**
 * Client-side pre-check: only a single SELECT/WITH statement is accepted. The authoritative check is
 * the dry run's statementType (see dryRun), which this cannot replace.
 */
export function checkSqlSafety(sql: string): SqlSafetyResult {
  const trimmed = sql.trim();
  if (!trimmed) {
    return refuse("forbidden", [], "SQL query is empty.");
  }

  const stripped = stripSqlCommentsAndLiterals(trimmed);
  if (stripped === null) {
    return refuse(
      "forbidden",
      [],
      "Read-only BigQuery policy refused SQL with an unterminated or ambiguous comment, string, or identifier."
    );
  }

  const statements = stripped
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

  if (statements.length === 0) {
    return refuse("forbidden", [], "SQL query contains only comments or whitespace.");
  }

  let severity: "safe" | "mutation" | "forbidden" = "safe";
  const keywords: string[] = [];

  for (const stmt of statements) {
    const m = stmt.match(/^[\s(]*([A-Za-z_][A-Za-z0-9_]*)/);
    const kw = m ? m[1].toLowerCase() : "";
    if (READ_ONLY_FIRST_KEYWORDS.has(kw)) continue;
    if (MUTATION_KEYWORDS.has(kw)) {
      if (severity !== "forbidden") severity = "mutation";
    } else {
      // Destructive DML, scripting, labels (`lbl: BEGIN`), or anything else that is not SELECT/WITH.
      severity = "forbidden";
    }
    const label = kw || "(non-keyword statement start)";
    if (!keywords.includes(label)) keywords.push(label);
  }

  if (severity !== "safe") {
    return refuse(
      severity,
      keywords,
      `Read-only BigQuery policy refused ${severity} SQL operation(s): ${keywords
        .map((k) => k.toUpperCase())
        .join(", ")}. Only a single SELECT/WITH statement is allowed.`
    );
  }

  if (statements.length > 1) {
    return refuse(
      "forbidden",
      [],
      "Read-only BigQuery policy refused forbidden SQL: multiple statements (scripts) are not allowed; send a single SELECT/WITH statement."
    );
  }

  return { safe: true, severity: "safe", keywords: [] };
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

  function resolveConfirmThresholdBytes(): number {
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
    // jobs.insert (not jobs.query) because only the Job resource reports statistics.query.statementType.
    const url = `${BQ_BASE_URL}/projects/${encodeURIComponent(project)}/jobs`;
    const res = await googleJsonRequest<{
      jobReference?: { location?: string };
      statistics?: {
        totalBytesProcessed?: string;
        numChildJobs?: string;
        query?: {
          totalBytesProcessed?: string;
          statementType?: string;
          cacheHit?: boolean;
          schema?: { fields?: BqField[] };
        };
      };
    }>(fetchFn, options.tokenProvider, url, {
      method: "POST",
      body: {
        jobReference: {
          projectId: project,
          ...(params.location ? { location: params.location } : {}),
        },
        configuration: {
          dryRun: true,
          query: { query: params.sql, useLegacySql: false },
        },
      },
    });

    // Server-side authoritative read-only check: BigQuery's own parse must say SELECT (scripts report SCRIPT).
    const statementType = res.statistics?.query?.statementType ?? "";
    const childJobs = Number(res.statistics?.numChildJobs ?? 0);
    if (statementType !== "SELECT" || childJobs > 0) {
      throw new Error(
        `Read-only BigQuery policy refused statement type "${
          statementType || "unknown"
        }" reported by the dry run; only a single SELECT statement is allowed.`
      );
    }

    // Fail closed: without a numeric estimate the cost gate cannot be enforced.
    const rawBytes =
      res.statistics?.query?.totalBytesProcessed ?? res.statistics?.totalBytesProcessed;
    if (
      (typeof rawBytes !== "string" && typeof rawBytes !== "number") ||
      !/^\d+$/.test(String(rawBytes).trim())
    ) {
      throw new Error(
        "BigQuery dry run did not report a numeric totalBytesProcessed; refusing to run without a cost estimate."
      );
    }
    const totalBytesProcessed = Number(rawBytes);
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
      statementType,
      cacheHit: Boolean(res.statistics?.query?.cacheHit),
      schema: mapSchemaFields(res.statistics?.query?.schema?.fields),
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

    const gateBytes = resolveConfirmThresholdBytes();
    const userCap =
      typeof params.maxBytesBilled === "number" &&
      Number.isFinite(params.maxBytesBilled) &&
      params.maxBytesBilled > 0
        ? Math.floor(params.maxBytesBilled)
        : undefined;

    const dry = await dryRun({
      sql: params.sql,
      projectId: params.projectId,
      location: params.location,
    });
    const estimate = dry.totalBytesProcessed;

    // Raising max_bytes_billed above the gate is itself a large-scan request and needs confirmation.
    if (!params.confirmLargeScan && userCap !== undefined && userCap > gateBytes) {
      return {
        executed: false,
        requiresConfirmation: true,
        reason: `max_bytes_billed ${formatBytes(userCap)} exceeds the ${formatBytes(
          gateBytes
        )} confirmation gate. Dry-run estimates ${dry.totalBytesHuman} (~$${dry.estimatedCostUsd} USD). Ask the user for explicit confirmation, then re-run with confirm_large_scan: true.`,
        dryRun: dry,
      };
    }

    const capBytes = userCap ?? gateBytes;
    if (estimate > capBytes && (!params.confirmLargeScan || userCap !== undefined)) {
      return {
        executed: false,
        requiresConfirmation: true,
        reason: `Dry-run estimates ${dry.totalBytesHuman} (~$${dry.estimatedCostUsd} USD), which exceeds the ${formatBytes(
          capBytes
        )} limit. Ask the user for explicit confirmation, then re-run with confirm_large_scan: true (and max_bytes_billed at or above the estimate if raising the cap).`,
        dryRun: dry,
      };
    }

    // Server-side safety net: maximumBytesBilled = estimate plus headroom, never above the confirmed cap.
    const headroomBytes = Math.max(
      Math.ceil(estimate * 1.1),
      estimate + 10 * 1024 ** 2,
      MIN_BYTES_BILLED_CAP
    );
    const effectiveMaxBytesBilled =
      estimate > capBytes ? headroomBytes : Math.min(capBytes, headroomBytes);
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
        timeoutMs: BQ_QUERY_TIMEOUT_MS,
        ...(params.location ? { location: params.location } : {}),
      },
      timeoutMs: BQ_CLIENT_TIMEOUT_MS,
    });

    if (res.jobComplete === false) {
      throw new Error(
        `BigQuery job ${res.jobReference?.jobId ?? "(unknown)"} did not complete within ${BQ_QUERY_TIMEOUT_MS / 1000}s. Narrow the query or add partition filters.`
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
