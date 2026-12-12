import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createGrafanaClient, resolveGrafanaConfig } from "./grafana.js";
import {
  getDashboardShape,
  listAlertsShape,
  listDatasourcesShape,
  queryLokiShape,
  queryPrometheusShape,
  searchDashboardsShape,
} from "./schemas.js";

const server = new McpServer({
  name: "xtack-grafana",
  version: "0.2.0",
});

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

let cachedClient: ReturnType<typeof createGrafanaClient> | undefined;

function getClient() {
  if (!cachedClient) {
    cachedClient = createGrafanaClient(resolveGrafanaConfig());
  }
  return cachedClient;
}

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
  "grafana_list_orgs",
  "List Grafana organizations accessible to the current user/certificate.",
  {},
  READ_ONLY_ANNOTATIONS,
  async () => {
    try {
      return toTextResult(await getClient().listOrgs());
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "grafana_search_dashboards",
  "Search Grafana dashboards by title query or tag.",
  searchDashboardsShape,
  READ_ONLY_ANNOTATIONS,
  async ({ query, tag, limit, org }) => {
    try {
      return toTextResult(
        await getClient().searchDashboards({ query, tag, limit, org })
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "grafana_get_dashboard",
  "Fetch a Grafana dashboard by UID with panel titles, datasources, and query expressions.",
  getDashboardShape,
  READ_ONLY_ANNOTATIONS,
  async ({ uid, include_raw, org }) => {
    try {
      return toTextResult(await getClient().getDashboard(uid, include_raw, org));
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "grafana_list_alerts",
  "List Grafana alerts, optionally filtered by state, dashboard UID, or name query.",
  listAlertsShape,
  READ_ONLY_ANNOTATIONS,
  async ({ state, dashboard_uid, query, limit, org }) => {
    try {
      return toTextResult(
        await getClient().listAlerts({
          state,
          dashboardUid: dashboard_uid,
          query,
          limit,
          org,
        })
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "grafana_list_datasources",
  "List available Grafana datasources (ID, name, and type).",
  listDatasourcesShape,
  READ_ONLY_ANNOTATIONS,
  async ({ org }) => {
    try {
      return toTextResult(await getClient().listDatasources(org));
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "grafana_query_prometheus",
  "Run an instant or range PromQL query against a Prometheus/Thanos datasource in Grafana. Response includes an exploreUrl deep link to view the live graph.",
  queryPrometheusShape,
  READ_ONLY_ANNOTATIONS,
  async ({ query, datasource_id, start, end, step, org }) => {
    try {
      return toTextResult(
        await getClient().queryPrometheus({
          query,
          datasourceId: datasource_id,
          start,
          end,
          step,
          org,
        })
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "grafana_query_loki",
  "Run a LogQL query_range against a Loki datasource in Grafana (every stream selector requires an exact '=' matcher on service/app/namespace/pod/job, max 24h span, max 2 concurrent queries). Response includes an exploreUrl deep link to view the live graph.",
  queryLokiShape,
  READ_ONLY_ANNOTATIONS,
  async ({ query, datasource_id, start, end, limit, direction, org }) => {
    try {
      return toTextResult(
        await getClient().queryLoki({
          query,
          datasourceId: datasource_id,
          start,
          end,
          limit,
          direction,
          org,
        })
      );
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
