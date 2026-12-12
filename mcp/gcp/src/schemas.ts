import { z } from "zod";
import { MAX_RETURN_ROWS } from "./bigquery.js";
import { LOG_SEVERITIES, MAX_LOG_FILTER_CHARS, MAX_RANGE_MINUTES } from "./gcp.js";

export const LOCATION_SCHEMA = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9-]{1,40}$/, "Invalid BigQuery location (e.g. US, EU, us-central1)")
  .optional()
  .describe("Optional BigQuery processing location");

export const listDatasetsShape = {
  project_id: z
    .string()
    .optional()
    .describe("GCP project ID (defaults to GOOGLE_CLOUD_PROJECT / ADC quota project)"),
  max_results: z.number().int().min(1).max(500).optional(),
};

export const listTablesShape = {
  project_id: z.string().optional().describe("GCP project ID"),
  dataset_id: z.string().min(1).describe("BigQuery dataset ID"),
  max_results: z.number().int().min(1).max(500).optional(),
};

export const getTableShape = {
  project_id: z.string().optional().describe("GCP project ID"),
  dataset_id: z.string().min(1).describe("BigQuery dataset ID"),
  table_id: z.string().min(1).describe("BigQuery table or view ID"),
};

export const dryRunShape = {
  sql: z.string().min(1).describe("Read-only Standard SQL query to validate"),
  project_id: z.string().optional().describe("Billing GCP project ID"),
  location: LOCATION_SCHEMA,
};

export const queryShape = {
  sql: z.string().min(1).describe("Read-only Standard SQL query"),
  project_id: z.string().optional().describe("Billing GCP project ID"),
  location: LOCATION_SCHEMA,
  max_results: z
    .number()
    .int()
    .min(1)
    .max(MAX_RETURN_ROWS)
    .optional()
    .describe(`Max rows to return (default 100, cap ${MAX_RETURN_ROWS})`),
  max_bytes_billed: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Hard cap on bytes billed. Values above the confirmation gate (default 20 GiB) require confirm_large_scan: true"
    ),
  confirm_large_scan: z
    .boolean()
    .optional()
    .describe("Set true only after explicit user confirmation for scans over the threshold"),
};

export const listProjectsShape = {
  filter: z.string().optional().describe("Optional Cloud Resource Manager filter"),
  page_size: z.number().int().min(1).max(200).optional(),
};

export const fetchLogsShape = {
  project_id: z.string().min(1).describe("GCP project ID"),
  filter: z
    .string()
    .max(MAX_LOG_FILTER_CHARS)
    .optional()
    .describe(`Additional Cloud Logging filter expression (max ${MAX_LOG_FILTER_CHARS} chars)`),
  text: z.string().optional().describe("Plain text search in textPayload/jsonPayload.message"),
  severity: z
    .preprocess((v) => (typeof v === "string" ? v.trim().toUpperCase() : v), z.enum(LOG_SEVERITIES))
    .optional()
    .describe(`Minimum severity (${LOG_SEVERITIES.join(", ")})`),
  range_minutes: z
    .number()
    .int()
    .min(1)
    .max(MAX_RANGE_MINUTES)
    .optional()
    .describe(`Lookback window in minutes (default 60, max ${MAX_RANGE_MINUTES} / 7 days)`),
  start_time: z.string().optional().describe("Optional ISO-8601 start timestamp"),
  end_time: z.string().optional().describe("Optional ISO-8601 end timestamp"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Max entries to return (default 50, max 200)"),
  page_token: z.string().optional(),
};

export const fetchMetricsShape = {
  project_id: z.string().min(1).describe("GCP project ID"),
  filter: z
    .string()
    .min(1)
    .describe('Monitoring filter (e.g. metric.type = "compute.googleapis.com/instance/cpu/utilization")'),
  range_minutes: z.number().int().min(1).max(MAX_RANGE_MINUTES).optional(),
  start_time: z.string().optional(),
  end_time: z.string().optional(),
  aligner: z
    .string()
    .regex(/^ALIGN_[A-Z0-9_]{1,40}$/, "Aligner must look like ALIGN_MEAN")
    .optional()
    .describe("Per-series aligner (default ALIGN_MEAN)"),
  reducer: z
    .string()
    .regex(/^REDUCE_[A-Z0-9_]{1,40}$/, "Reducer must look like REDUCE_SUM")
    .optional()
    .describe("Optional cross-series reducer"),
  group_by_fields: z.array(z.string()).optional(),
};

export const queryPromqlShape = {
  project_id: z.string().min(1).describe("GCP project ID"),
  query: z.string().min(1).describe("PromQL expression"),
  range_minutes: z.number().int().min(1).max(MAX_RANGE_MINUTES).optional(),
  start_time: z.string().optional(),
  end_time: z.string().optional(),
  step_seconds: z.number().int().min(10).optional(),
};

export const listCloudSqlShape = {
  project_id: z.string().min(1).describe("GCP project ID"),
};

export const listPubsubShape = {
  project_id: z.string().min(1).describe("GCP project ID"),
};
