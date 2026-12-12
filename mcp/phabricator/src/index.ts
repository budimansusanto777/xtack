import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createConduitClient, resolveConduitConfig } from "./conduit.js";
import {
  createTaskShape,
  getDiffShape,
  getTaskShape,
  searchTasksShape,
} from "./schemas.js";

const server = new McpServer({
  name: "xtack-phabricator",
  version: "0.2.0",
});

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

let cachedClient: ReturnType<typeof createConduitClient> | undefined;

function getClient() {
  if (!cachedClient) {
    cachedClient = createConduitClient(resolveConduitConfig());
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
  "phab_get_task",
  "Fetch a Phabricator Maniphest task (details, attachments, and transaction comments) by ID such as T12345.",
  getTaskShape,
  READ_ONLY_ANNOTATIONS,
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
  searchTasksShape,
  READ_ONLY_ANNOTATIONS,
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
  "Fetch a Phabricator Differential revision (metadata, comments, and optional raw diff, file summary, or filtered file diffs) by ID such as D12345. rawDiff is capped at 200000 characters (rawDiffTruncated: true plus rawDiffOriginalLength when cut).",
  getDiffShape,
  READ_ONLY_ANNOTATIONS,
  async ({ id, include_raw_diff, summary_only, files }) => {
    try {
      return toTextResult(
        await getClient().getDiff(id, include_raw_diff, {
          summaryOnly: summary_only,
          files,
        })
      );
    } catch (err) {
      return toErrorResult(err);
    }
  }
);

server.tool(
  "phab_create_task",
  "Two-phase Maniphest task creation. Phase 1 (no confirm_token): returns a preview (title, description, priority, owner, projects, parent, open-title duplicate check) and a confirm_token; nothing is created. Show the preview to the user. Phase 2: only after the user explicitly approves, call again with the identical fields plus confirm_token to create the task via maniphest.edit. Each preview issues a fresh single-use token; reusing a token is refused, and any field change or a server restart invalidates it.",
  createTaskShape,
  {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  async ({
    title,
    description,
    priority,
    project_phids,
    owner_phid,
    parent_phid,
    allow_duplicate,
    confirm_token,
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
          confirmToken: confirm_token,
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
