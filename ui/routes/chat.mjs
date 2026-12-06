// @ts-check
import fs from "node:fs";
import { readJsonBody, sendJson } from "../lib/http.mjs";

/** Agent Chat sessions, presets, attachments, projects root, and workspace memory. */
export function createChatRoutes(ctx) {
  const { chat, defaultWorkspaceDir, projects } = ctx;

  const { getProjectsPayload, pickFolderNative, readProjectsRootPath, writeProjectsRootPath } = projects;

  /** @returns {Promise<boolean>} true when the request was handled. */
  return async function handle(req, res, { method, pathname, reqUrl }) {
    if (method === "GET" && pathname === "/api/chat/models") {
      const refresh = reqUrl.searchParams.get("refresh") === "1";
      return sendJson(res, 200, await chat.inspectModels(refresh));
    }

    if (method === "GET" && pathname === "/api/presets") {
      return sendJson(res, 200, await chat.listPresets());
    }

    const presetMatch = pathname.match(/^\/api\/presets\/([^/]+)$/);
    if (presetMatch) {
      const presetId = decodeURIComponent(presetMatch[1]);
      if (method === "PUT") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await chat.savePreset(body, presetId));
      }
      if (method === "DELETE") {
        return sendJson(res, 200, await chat.deletePreset(presetId));
      }
    }

    if (method === "GET" && pathname === "/api/chat/sessions") {
      return sendJson(res, 200, { sessions: chat.listSessions() });
    }

    if (method === "POST" && pathname === "/api/chat/sessions") {
      const body = await readJsonBody(req);
      if (!body.workspaceDir) {
        const configuredRoot = readProjectsRootPath();
        // A stale configured root falls back to the default instead of failing the request.
        if (configuredRoot && fs.existsSync(configuredRoot) && fs.statSync(configuredRoot).isDirectory()) {
          body.workspaceDir = configuredRoot;
        }
      }
      return sendJson(res, 201, await chat.createSession(body));
    }

    if (pathname === "/api/chat/sessions/prune") {
      if (method === "GET") {
        const mode = reqUrl.searchParams.get("mode") || "older_than";
        const olderThanDays = reqUrl.searchParams.get("olderThanDays") ?? "14";
        const keepRecent = reqUrl.searchParams.get("keepRecent") ?? "0";
        return sendJson(
          res,
          200,
          await chat.pruneSessions({
            mode,
            olderThanDays,
            keepRecent,
            dryRun: true,
          })
        );
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await chat.pruneSessions(body));
      }
    }

    const chatSessionMatch = pathname.match(/^\/api\/chat\/sessions\/([^/]+)$/);
    if (chatSessionMatch) {
      const sessionId = decodeURIComponent(chatSessionMatch[1]);
      if (method === "GET") {
        return sendJson(res, 200, chat.readSession(sessionId));
      }
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, chat.renameSession(sessionId, body.title));
      }
      if (method === "DELETE") {
        return sendJson(res, 200, await chat.deleteSession(sessionId));
      }
    }

    const chatTurnMatch = pathname.match(/^\/api\/chat\/sessions\/([^/]+)\/turn$/);
    if (chatTurnMatch && method === "POST") {
      const sessionId = decodeURIComponent(chatTurnMatch[1]);
      const body = await readJsonBody(req);
      await chat.runChatTurn(req, res, sessionId, body);
      return true;
    }

    const chatStreamMatch = pathname.match(/^\/api\/chat\/sessions\/([^/]+)\/stream$/);
    if (chatStreamMatch && method === "GET") {
      const sessionId = decodeURIComponent(chatStreamMatch[1]);
      await chat.attachSessionStream(req, res, sessionId);
      return true;
    }

    const chatStopMatch = pathname.match(/^\/api\/chat\/sessions\/([^/]+)\/stop$/);
    if (chatStopMatch && method === "POST") {
      const sessionId = decodeURIComponent(chatStopMatch[1]);
      return sendJson(res, 200, chat.stopSession(sessionId));
    }

    const chatPermMatch = pathname.match(/^\/api\/chat\/sessions\/([^/]+)\/permission$/);
    if (chatPermMatch && method === "POST") {
      const sessionId = decodeURIComponent(chatPermMatch[1]);
      const body = await readJsonBody(req);
      return sendJson(res, 200, chat.respondToPermission(sessionId, body));
    }

    const chatAttachUploadMatch = pathname.match(
      /^\/api\/chat\/sessions\/([^/]+)\/attachments$/
    );
    if (chatAttachUploadMatch && method === "POST") {
      const sessionId = decodeURIComponent(chatAttachUploadMatch[1]);
      const fileName = reqUrl.searchParams.get("name") || "attachment";
      const mimeType = req.headers["content-type"] || "application/octet-stream";
      const saved = await chat.saveAttachment(
        sessionId,
        { name: fileName, mimeType },
        req
      );
      return sendJson(res, 201, {
        id: saved.id,
        name: saved.name,
        size: saved.size,
        mimeType: saved.mimeType,
        url: saved.url,
      });
    }

    const chatAttachGetMatch = pathname.match(
      /^\/api\/chat\/sessions\/([^/]+)\/attachments\/([^/]+)$/
    );
    if (chatAttachGetMatch && method === "GET") {
      const sessionId = decodeURIComponent(chatAttachGetMatch[1]);
      const storedName = decodeURIComponent(chatAttachGetMatch[2]);
      const file = chat.resolveAttachmentFile(sessionId, storedName);
      const safeInline = /^image\/(png|jpeg|gif|webp)$/.test(file.mimeType);
      res.writeHead(200, {
        "Content-Type": file.mimeType,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": safeInline
          ? "inline"
          : `attachment; filename="${file.fileName.replace(/"/g, "")}"`,
      });
      fs.createReadStream(file.filePath)
        .on("error", (err) => {
          console.error(`[xtack ui] attachment read failed: ${err.message}`);
          res.destroy?.(err);
        })
        .pipe(res);
      return true;
    }

    if (method === "POST" && pathname === "/api/chat/tickets/append-summary") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, chat.appendTicketSummary(body));
    }

    if (method === "GET" && pathname === "/api/projects") {
      return sendJson(res, 200, getProjectsPayload());
    }

    if (method === "POST" && pathname === "/api/projects/pick-root") {
      const picked = await pickFolderNative();
      if (!picked?.cancelled && picked?.path) {
        writeProjectsRootPath(picked.path);
      }
      return sendJson(res, 200, {
        cancelled: Boolean(picked?.cancelled),
        ...getProjectsPayload(),
      });
    }

    if (method === "PUT" && pathname === "/api/projects/roots") {
      const body = await readJsonBody(req);
      writeProjectsRootPath(body.rootPath ?? body.rootPaths ?? body.roots ?? "");
      return sendJson(res, 200, getProjectsPayload());
    }

    if (method === "GET" && pathname === "/api/memory") {
      const workspaceDir =
        reqUrl.searchParams.get("workspaceDir") || defaultWorkspaceDir;
      return sendJson(res, 200, chat.memory.getMemory(workspaceDir));
    }

    if (method === "PUT" && pathname === "/api/memory") {
      const body = await readJsonBody(req);
      return sendJson(
        res,
        200,
        await chat.memory.saveMemory({
          workspaceDir: body.workspaceDir || defaultWorkspaceDir,
          content: body.content,
          expectedVersion: body.expectedVersion,
        })
      );
    }

    if (method === "POST" && pathname === "/api/memory/note") {
      const body = await readJsonBody(req);
      return sendJson(
        res,
        200,
        await chat.memory.appendMemoryNote({
          workspaceDir: body.workspaceDir || defaultWorkspaceDir,
          section: body.section,
          text: body.text,
          sessionId: body.sessionId,
        })
      );
    }

    if (method === "POST" && pathname === "/api/memory/compact") {
      const body = await readJsonBody(req);
      return sendJson(
        res,
        200,
        await chat.memory.compactMemory(
          body.workspaceDir || defaultWorkspaceDir
        )
      );
    }

    return false;
  };
}
