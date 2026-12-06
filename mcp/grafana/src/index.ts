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

let cachedClient: ReturnType<typeof createGrafanaClient> | undefined;

function getClient() {
  if (!cachedClient) {
    cachedClient = createGrafanaClient(resolveGrafanaConfig());
  }
  return cachedClient;
}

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
  "Run a LogQL query_range against a Loki datasource in Grafana. Response includes an exploreUrl deep link to view the live graph.",
  queryLokiShape,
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

const transport = new StdioServerTransport();
await server.connect(transport);
