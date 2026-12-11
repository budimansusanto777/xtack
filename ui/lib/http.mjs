// @ts-check
export const MAX_BODY_BYTES = 1024 * 1024;

export function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
  return true;
}

/**
 * Report a failed request. Sends a JSON error when headers are not sent yet.
 * A streaming route (SSE) that already sent headers cannot switch to JSON, so
 * log to stderr and abort the response. Never throws, so a failure here cannot
 * become an unhandled rejection that kills the server.
 */
export function sendError(res, err) {
  const message = err instanceof Error ? err.message : String(err);
  try {
    if (!res.headersSent) {
      const status =
        typeof err?.status === "number" && err.status >= 400 ? err.status : 500;
      return sendJson(res, status, {
        error: message,
        ...(err?.currentVersion ? { currentVersion: err.currentVersion } : {}),
      });
    }
    console.error(
      `[xtack ui] request failed after response headers were sent: ${err?.stack || message}`
    );
  } catch (sendErr) {
    console.error(
      `[xtack ui] could not send error response for "${message}": ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`
    );
  }
  if (!res.writableEnded) res.destroy?.();
  return true;
}

export function sendText(res, status, contentType, body) {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
  });
  res.end(body);
  return true;
}

export async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body exceeds 1 MiB limit."), {
        status: 413,
      });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON body."), { status: 400 });
  }
}

const ALLOWED_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Block DNS rebinding (Host allowlist) and CSRF (custom header that cross-site
 * pages cannot send without a CORS preflight, which this server never approves).
 * Returns an error message, or null when the request is allowed.
 */
export function checkRequestOrigin(req, method) {
  const host = String(req.headers?.host || "").toLowerCase();
  const m = host.match(/^(127\.0\.0\.1|localhost|\[::1\]):(\d+)$/);
  if (!m || !ALLOWED_HOSTNAMES.has(m[1])) return "Forbidden host.";
  const localPort = req.socket?.localPort;
  if (localPort && Number(m[2]) !== localPort) return "Forbidden host.";
  if (method === "GET" || method === "HEAD") return null;
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let o;
    try {
      o = new URL(origin);
    } catch {
      return "Forbidden origin.";
    }
    if (o.protocol !== "http:" || !ALLOWED_HOSTNAMES.has(o.hostname) || o.port !== m[2]) {
      return "Forbidden origin.";
    }
  }
  if (req.headers["x-xtack-csrf"] !== "1") return "Missing X-Xtack-Csrf header.";
  return null;
}
