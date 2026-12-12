// @ts-check
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createChatController } from "./chat.mjs";
import { createClients } from "./lib/clients.mjs";
import { checkRequestOrigin, sendError, sendJson, sendText } from "./lib/http.mjs";
import { createProjects } from "./lib/projects.mjs";
import { terminateChild } from "./lib/run-process.mjs";
import { createChatRoutes } from "./routes/chat.mjs";
import { createConfigRoutes } from "./routes/config.mjs";
import { createObservabilityRoutes } from "./routes/observability.mjs";
import { createPersonasRoutes } from "./routes/personas.mjs";
import { createPlaybooksRoutes } from "./routes/playbooks.mjs";
import { createReviewsRoutes } from "./routes/reviews.mjs";
import { createTicketsRoutes } from "./routes/tickets.mjs";

// Re-exported for tests and external callers that import from server.mjs.
export { inspectCert, parseGhAuthStatus } from "./lib/config.mjs";
export { checkRequestOrigin } from "./lib/http.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_DIR = path.resolve(__dirname, "..");

export function createAppHandler(options = {}) {
  const repoDir = path.resolve(options.repoDir || DEFAULT_REPO_DIR);
  const uiDir = path.resolve(options.uiDir || __dirname);
  const env = options.env || process.env;
  const homeDir = options.homeDir || os.homedir();
  const installDir = path.resolve(
    options.installDir ||
      env.XTACK_INSTALL_DIR ||
      path.join(homeDir, ".gemini/config/plugins/xtack")
  );
  const arcrcPath =
    options.arcrcPath || path.join(homeDir, ".arcrc");
  const nowFn = options.nowFn || Date.now;
  const defaultWorkspaceDir = path.resolve(
    options.defaultWorkspaceDir || repoDir
  );

  // One-shot CLI children (gh, install script, agy/claude probes) that shutdown() terminates.
  const liveChildren = new Set();
  const chat = createChatController({
    repoDir: defaultWorkspaceDir,
    pluginDir: repoDir,
    installDir,
    env,
    homeDir,
    nowFn,
    agyBinary: options.agyBinary,
    claudeBinary: options.claudeBinary,
    execRunner: options.chatExecRunner,
    spawnRunner: options.chatSpawnRunner,
    liveChildren,
  });

  const ctx = {
    options,
    repoDir,
    uiDir,
    env,
    homeDir,
    installDir,
    arcrcPath,
    nowFn,
    defaultWorkspaceDir,
    chat,
    liveChildren,
  };
  ctx.clients = createClients(ctx);
  ctx.projects = createProjects(ctx);
  const routeHandlers = [
    createConfigRoutes(ctx),
    createObservabilityRoutes(ctx),
    createPersonasRoutes(ctx),
    createPlaybooksRoutes(ctx),
    createTicketsRoutes(ctx),
    createReviewsRoutes(ctx),
    createChatRoutes(ctx),
  ];

  handleRequest.shutdown = () => {
    chat.stopAll();
    for (const child of liveChildren) terminateChild(child);
  };
  return handleRequest;

  async function handleRequest(req, res) {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;
    const method = (req.method || "GET").toUpperCase();

    const forbidden = checkRequestOrigin(req, method);
    if (forbidden) {
      return sendJson(res, 403, { error: forbidden });
    }

    try {
      if (method === "GET" && pathname === "/") {
        return sendText(
          res,
          200,
          "text/html; charset=utf-8",
          fs.readFileSync(path.join(uiDir, "index.html"), "utf8")
        );
      }
      if (method === "GET" && (pathname === "/favicon.png" || pathname === "/favicon.ico")) {
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=3600",
        });
        return res.end(fs.readFileSync(path.join(uiDir, "favicon.png")));
      }
      if (method === "GET" && pathname === "/styles.css") {
        return sendText(
          res,
          200,
          "text/css; charset=utf-8",
          fs.readFileSync(path.join(uiDir, "styles.css"), "utf8")
        );
      }
      // Browser ES modules: flat names only, so requests cannot leave ui/js.
      const jsMatch = pathname.match(/^\/js\/([a-z0-9-]+\.js)$/);
      if (method === "GET" && jsMatch) {
        const jsPath = path.join(uiDir, "js", jsMatch[1]);
        if (!fs.existsSync(jsPath)) {
          return sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
        }
        return sendText(
          res,
          200,
          "text/javascript; charset=utf-8",
          fs.readFileSync(jsPath, "utf8")
        );
      }

      const route = { method, pathname, reqUrl };
      for (const handle of routeHandlers) {
        if (await handle(req, res, route)) return;
      }

      return sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      // An SSE route may have sent headers already; sendError handles both cases.
      return sendError(res, err);
    }
  }
}

/**
 * node:http server for the app handler. The final .catch keeps any request
 * failure from becoming an unhandled rejection, which would kill the server.
 */
export function createHttpServer(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((err) => sendError(res, err));
  });
  // Long-running SSE chat turns can exceed Node's default 5-minute requestTimeout.
  server.requestTimeout = 0;
  server.setTimeout(0);
  return server;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const port = Number(process.env.XTACK_UI_PORT) || 4317;
  const host = "127.0.0.1";
  const handler = createAppHandler();
  const server = createHttpServer(handler);
  server.listen(port, host, () => {
    console.log(`xtack workbench running at http://${host}:${port}`);
  });
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      handler.shutdown();
      server.close();
      process.exit(0);
    });
  }
}
