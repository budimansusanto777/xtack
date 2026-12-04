import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createConduitClient, resolveConduitConfig } from "./conduit.js";

const server = new McpServer({
  name: "xtack-phabricator",
  version: "0.1.0",
});

let cachedClient: ReturnType<typeof createConduitClient> | undefined;

function getClient() {
  if (!cachedClient) {
    cachedClient = createConduitClient(resolveConduitConfig());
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
  "phab_get_task",
  "Fetch a Phabricator Maniphest task (details, attachments, and transaction comments) by ID such as T12345.",
  {
    id: z.string().describe("Maniphest task ID, e.g. T12345 or 12345"),
  },
  async ({ id }) => {
    try {
      return toTextResult(await getClient().getTask(id));
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "phab_search_tasks",
  "Search Phabricator Maniphest tasks by text query and/or statuses.",
  {
    query: z.string().optional().describe("Full-text search query"),
    statuses: z
      .array(z.string())
      .optional()
      .describe("Optional task status filter, e.g. ['open']"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Max tasks to return (1-50, default 10)"),
  },
  async ({ query, statuses, limit }) => {
    try {
      return toTextResult(
        await getClient().searchTasks({ query, statuses, limit })
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "phab_get_diff",
  "Fetch a Phabricator Differential revision (metadata, comments, and optional raw diff) by ID such as D12345.",
  {
    id: z.string().describe("Differential revision ID, e.g. D12345 or 12345"),
    include_raw_diff: z
      .boolean()
      .default(true)
      .describe("Whether to also fetch the raw unified diff"),
  },
  async ({ id, include_raw_diff }) => {
    try {
      return toTextResult(await getClient().getDiff(id, include_raw_diff));
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "phab_create_task",
  "Create a new Phabricator Maniphest task via maniphest.edit. Only call after explicit user confirmation of the drafted title and description.",
  {
    title: z.string().min(1).describe("Concise task title"),
    description: z
      .string()
      .min(1)
      .describe("Structured task description"),
    priority: z
      .string()
      .optional()
      .describe("Optional priority keyword (e.g. unbreak, triage, high, normal, low, wish)"),
    project_phids: z
      .array(z.string())
      .optional()
      .describe("Optional project PHIDs to attach"),
    owner_phid: z
      .string()
      .optional()
      .describe("Optional owner user PHID"),
    parent_phid: z
      .string()
      .optional()
      .describe("Optional parent task PHID"),
    allow_duplicate: z
      .boolean()
      .default(false)
      .describe("Set true only when explicitly creating despite an open exact-title match"),
  },
  async ({
    title,
    description,
    priority,
    project_phids,
    owner_phid,
    parent_phid,
    allow_duplicate,
  }) => {
    try {
      return toTextResult(
        await getClient().createTask({
          title,
          description,
          priority,
          projectPhids: project_phids,
          ownerPhid: owner_phid,
          parentPhid: parent_phid,
          allowDuplicate: allow_duplicate,
        })
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
