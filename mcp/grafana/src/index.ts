import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createGrafanaClient, resolveGrafanaConfig } from "./grafana.js";

const server = new McpServer({
  name: "xtack-grafana",
  version: "0.1.0",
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

const orgSchema = z
  .union([z.string(), z.number().int().positive()])
  .optional()
  .describe(
    "Optional Grafana organization name or numeric org ID (sent via X-Grafana-Org-Id)"
  );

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
  {
    query: z.string().optional().describe("Search query matching dashboard title"),
    tag: z.string().optional().describe("Filter by dashboard tag, e.g. s:myservice"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Max dashboards to return (1-50, default 20)"),
    org: orgSchema,
  },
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
  {
    uid: z.string().describe("Dashboard UID"),
    include_raw: z
      .boolean()
      .default(false)
      .describe("Return full raw dashboard JSON instead of compacted panels"),
    org: orgSchema,
  },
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
  {
    state: z
      .string()
      .optional()
      .describe("Optional alert state filter, e.g. alerting, ok, paused, no_data"),
    dashboard_uid: z.string().optional().describe("Optional dashboard UID filter"),
    query: z.string().optional().describe("Optional alert name query"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Max alerts to return (1-100, default 30)"),
    org: orgSchema,
  },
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
  {
    org: orgSchema,
  },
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
  "Run an instant or range PromQL query against a Prometheus/Thanos datasource in Grafana.",
  {
    query: z.string().describe("PromQL expression"),
    datasource_id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Optional datasource ID (defaults to Thanos or first prometheus datasource)"),
    start: z
      .string()
      .optional()
      .describe("Range start (RFC3339/ISO-8601 or unix seconds); requires end"),
    end: z
      .string()
      .optional()
      .describe("Range end (RFC3339/ISO-8601 or unix seconds); requires start"),
    step: z.string().optional().describe("Range step (default 60s)"),
    org: orgSchema,
  },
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
  "Run a LogQL query_range against a Loki datasource in Grafana.",
  {
    query: z.string().describe("LogQL query, e.g. {service=\"api\"} |= \"error\""),
    datasource_id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Optional Loki datasource ID"),
    start: z
      .string()
      .optional()
      .describe("Start time (ISO-8601 or unix seconds; defaults to 60m ago)"),
    end: z
      .string()
      .optional()
      .describe("End time (ISO-8601 or unix seconds; defaults to now)"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe("Max log entries (1-500, default 50)"),
    direction: z
      .enum(["forward", "backward"])
      .optional()
      .describe("Log order (default backward)"),
    org: orgSchema,
  },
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
