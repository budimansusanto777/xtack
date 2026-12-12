import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createGoogleTokenProvider } from "./auth.js";
import { createBigQueryClient } from "./bigquery.js";
import { createGcpClient } from "./gcp.js";
import {
  dryRunShape,
  fetchLogsShape,
  fetchMetricsShape,
  getTableShape,
  listCloudSqlShape,
  listDatasetsShape,
  listProjectsShape,
  listPubsubShape,
  listTablesShape,
  queryPromqlShape,
  queryShape,
} from "./schemas.js";

const server = new McpServer({
  name: "xtack-gcp",
  version: "0.2.0",
});

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const tokenProvider = createGoogleTokenProvider();
const bqClient = createBigQueryClient({ tokenProvider });
const gcpClient = createGcpClient({ tokenProvider });

// toTextResult/toErrorResult are identical in mcp/{phabricator,grafana,gcp}/src/index.ts.
// The packages build independently, so keep the three copies in sync.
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
  listDatasetsShape,
  READ_ONLY_ANNOTATIONS,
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
  listTablesShape,
  READ_ONLY_ANNOTATIONS,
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
  getTableShape,
  READ_ONLY_ANNOTATIONS,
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
  dryRunShape,
  READ_ONLY_ANNOTATIONS,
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
  "Run a strictly read-only BigQuery query. Always dry-runs first, blocks DDL/write DML, enforces maximumBytesBilled, and pauses above 20 GiB unless confirm_large_scan is true.",
  queryShape,
  READ_ONLY_ANNOTATIONS,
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
  listProjectsShape,
  READ_ONLY_ANNOTATIONS,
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
  fetchLogsShape,
  READ_ONLY_ANNOTATIONS,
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
  fetchMetricsShape,
  READ_ONLY_ANNOTATIONS,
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
  queryPromqlShape,
  READ_ONLY_ANNOTATIONS,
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
  listCloudSqlShape,
  READ_ONLY_ANNOTATIONS,
  async ({ project_id }) => {
    try {
      return toTextResult(await gcpClient.listCloudSqlInstances(project_id));
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "gcp_list_pubsub",
  "List Pub/Sub topics and subscriptions in a GCP project with their settings (delivery type, ack deadline, retention, ordering, exactly-once, expiration, dead-letter topic). Push endpoints, identities, labels, and filter text are omitted.",
  listPubsubShape,
  READ_ONLY_ANNOTATIONS,
  async ({ project_id }) => {
    try {
      const [topics, subscriptions] = await Promise.all([
        gcpClient.listPubsubTopics(project_id),
        gcpClient.listPubsubSubscriptions(project_id),
      ]);
      return toTextResult({
        projectId: topics.projectId,
        topics: topics.topics,
        subscriptions: subscriptions.subscriptions,
        truncated: topics.truncated || subscriptions.truncated,
      });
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
