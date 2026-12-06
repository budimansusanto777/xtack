import { z } from "zod";

export const orgSchema = z
  .union([z.string(), z.number().int().positive()])
  .optional()
  .describe(
    "Optional Grafana organization name or numeric org ID (sent via X-Grafana-Org-Id)"
  );

export const searchDashboardsShape = {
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
};

export const getDashboardShape = {
  uid: z.string().describe("Dashboard UID"),
  include_raw: z
    .boolean()
    .default(false)
    .describe("Return full raw dashboard JSON instead of compacted panels"),
  org: orgSchema,
};

export const listAlertsShape = {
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
};

export const listDatasourcesShape = {
  org: orgSchema,
};

export const queryPrometheusShape = {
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
  step: z
    .string()
    .regex(/^\d+(ms|s|m|h|d|w)?$/, "step must be a number with optional unit (ms|s|m|h|d|w), e.g. 60s")
    .optional()
    .describe("Range step, e.g. 30s, 5m, or 60 (default 60s)"),
  org: orgSchema,
};

export const queryLokiShape = {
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
};
