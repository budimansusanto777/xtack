import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createGoogleTokenProvider } from "./auth.js";
import {
  createBigQueryClient,
  MAX_RETURN_ROWS,
} from "./bigquery.js";
import { createGcpClient } from "./gcp.js";

const server = new McpServer({
  name: "xtack-gcp",
  version: "0.1.0",
});

const tokenProvider = createGoogleTokenProvider();
const bqClient = createBigQueryClient({ tokenProvider });
const gcpClient = createGcpClient({ tokenProvider });

function toTextResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function toErrorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

server.tool(
  "bq_list_datasets",
  "List BigQuery datasets in a GCP project.",
  {
    project_id: z
      .string()
      .optional()
      .describe("GCP project ID (defaults to GOOGLE_CLOUD_PROJECT / ADC quota project)"),
    max_results: z.number().int().min(1).max(500).optional(),
  },
  async ({ project_id, max_results }) => {
    try {
      return toTextResult(await bqClient.listDatasets(project_id, max_results));
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "bq_list_tables",
  "List BigQuery tables and views in a dataset.",
  {
    project_id: z.string().optional().describe("GCP project ID"),
    dataset_id: z.string().min(1).describe("BigQuery dataset ID"),
    max_results: z.number().int().min(1).max(500).optional(),
  },
  async ({ project_id, dataset_id, max_results }) => {
    try {
      return toTextResult(
        await bqClient.listTables(project_id, dataset_id, max_results)
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "bq_get_table",
  "Inspect a BigQuery table schema, row count, byte size, partitioning, and clustering.",
  {
    project_id: z.string().optional().describe("GCP project ID"),
    dataset_id: z.string().min(1).describe("BigQuery dataset ID"),
    table_id: z.string().min(1).describe("BigQuery table or view ID"),
  },
  async ({ project_id, dataset_id, table_id }) => {
    try {
      return toTextResult(
        await bqClient.getTable(project_id, dataset_id, table_id)
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "bq_dry_run",
  "Validate Standard SQL against BigQuery using dryRun (scans 0 bytes) and return estimated bytes processed and cost.",
  {
    sql: z.string().min(1).describe("Read-only Standard SQL query to validate"),
    project_id: z.string().optional().describe("Billing GCP project ID"),
    location: z.string().optional().describe("Optional BigQuery processing location"),
  },
  async ({ sql, project_id, location }) => {
    try {
      return toTextResult(
        await bqClient.dryRun({ sql, projectId: project_id, location })
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "bq_query",
  "Run a strictly read-only BigQuery query. Always dry-runs first, blocks DDL/write DML, enforces maximumBytesBilled, and pauses above 100 GiB unless confirm_large_scan is true.",
  {
    sql: z.string().min(1).describe("Read-only Standard SQL query"),
    project_id: z.string().optional().describe("Billing GCP project ID"),
    location: z.string().optional().describe("Optional BigQuery processing location"),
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
      .describe("Override scan confirmation threshold in bytes (default 100 GiB)"),
    confirm_large_scan: z
      .boolean()
      .optional()
      .describe("Set true only after explicit user confirmation for scans over the threshold"),
  },
  async ({
    sql,
    project_id,
    location,
    max_results,
    max_bytes_billed,
    confirm_large_scan,
  }) => {
    try {
      return toTextResult(
        await bqClient.query({
          sql,
          projectId: project_id,
          location,
          maxResults: max_results,
          maxBytesBilled: max_bytes_billed,
          confirmLargeScan: confirm_large_scan,
        })
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "gcp_list_projects",
  "List active GCP projects accessible to the configured Google credentials.",
  {
    filter: z.string().optional().describe("Optional Cloud Resource Manager filter"),
    page_size: z.number().int().min(1).max(200).optional(),
  },
  async ({ filter, page_size }) => {
    try {
      return toTextResult(
        await gcpClient.listProjects({ filter, pageSize: page_size })
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "gcp_fetch_logs",
  "Fetch read-only Cloud Logging entries for a GCP project with secret and PII redaction.",
  {
    project_id: z.string().min(1).describe("GCP project ID"),
    filter: z.string().optional().describe("Additional Cloud Logging filter expression"),
    text: z.string().optional().describe("Plain text search in textPayload/jsonPayload.message"),
    severity: z
      .string()
      .optional()
      .describe("Minimum severity (DEFAULT, DEBUG, INFO, WARNING, ERROR, CRITICAL)"),
    range_minutes: z
      .number()
      .int()
      .min(1)
      .max(43200)
      .optional()
      .describe("Lookback window in minutes (default 60, max 43200)"),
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
  },
  async ({
    project_id,
    filter,
    text,
    severity,
    range_minutes,
    start_time,
    end_time,
    limit,
    page_token,
  }) => {
    try {
      return toTextResult(
        await gcpClient.fetchLogs({
          projectId: project_id,
          filter,
          text,
          severity,
          rangeMinutes: range_minutes,
          startTime: start_time,
          endTime: end_time,
          limit,
          pageToken: page_token,
        })
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "gcp_fetch_metrics",
  "Fetch read-only Cloud Monitoring time series for a GCP project.",
  {
    project_id: z.string().min(1).describe("GCP project ID"),
    filter: z
      .string()
      .min(1)
      .describe('Monitoring filter (e.g. metric.type = "compute.googleapis.com/instance/cpu/utilization")'),
    range_minutes: z.number().int().min(1).max(43200).optional(),
    start_time: z.string().optional(),
    end_time: z.string().optional(),
    aligner: z.string().optional().describe("Per-series aligner (default ALIGN_MEAN)"),
    reducer: z.string().optional().describe("Optional cross-series reducer"),
    group_by_fields: z.array(z.string()).optional(),
  },
  async ({
    project_id,
    filter,
    range_minutes,
    start_time,
    end_time,
    aligner,
    reducer,
    group_by_fields,
  }) => {
    try {
      return toTextResult(
        await gcpClient.fetchMetrics({
          projectId: project_id,
          filter,
          rangeMinutes: range_minutes,
          startTime: start_time,
          endTime: end_time,
          aligner,
          reducer,
          groupByFields: group_by_fields,
        })
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "gcp_query_promql",
  "Run a read-only PromQL range query via Google Cloud Monitoring Prometheus API.",
  {
    project_id: z.string().min(1).describe("GCP project ID"),
    query: z.string().min(1).describe("PromQL expression"),
    range_minutes: z.number().int().min(1).max(43200).optional(),
    start_time: z.string().optional(),
    end_time: z.string().optional(),
    step_seconds: z.number().int().min(10).optional(),
  },
  async ({
    project_id,
    query,
    range_minutes,
    start_time,
    end_time,
    step_seconds,
  }) => {
    try {
      return toTextResult(
        await gcpClient.queryPromql({
          projectId: project_id,
          query,
          rangeMinutes: range_minutes,
          startTime: start_time,
          endTime: end_time,
          stepSeconds: step_seconds,
        })
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "gcp_list_cloudsql",
  "List Cloud SQL instances in a GCP project (version, tier, region, state, Query Insights flag).",
  {
    project_id: z.string().min(1).describe("GCP project ID"),
  },
  async ({ project_id }) => {
    try {
      return toTextResult(await gcpClient.listCloudSqlInstances(project_id));
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
