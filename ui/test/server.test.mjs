import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAppHandler, inspectCert } from "../server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REAL_REPO_DIR = path.resolve(__dirname, "../..");
const REAL_UI_DIR = path.resolve(__dirname, "..");

async function invoke(handler, method, urlPath, body) {
  const payload =
    body === undefined
      ? []
      : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))];
  const req = Readable.from(payload);
  req.method = method;
  req.url = urlPath;
  req.headers = {};

  let statusCode = 200;
  let headers = {};
  const chunks = [];

  await new Promise((resolve) => {
    const res = {
      writeHead(status, hdrs = {}) {
        statusCode = status;
        headers = hdrs;
      },
      end(data) {
        if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
        resolve();
      },
    };
    Promise.resolve(handler(req, res)).catch((err) => {
      statusCode = 500;
      chunks.push(Buffer.from(JSON.stringify({ error: err.message })));
      resolve();
    });
  });

  const text = Buffer.concat(chunks).toString("utf8");
  return {
    status: statusCode,
    headers,
    text,
    json: () => JSON.parse(text),
  };
}

function setupFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xtack-ui-test-"));
  const repoDir = path.join(root, "repo");
  const installDir = path.join(root, "install");
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(path.join(repoDir, "agents"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "personas"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "skills/xtack-ticket"), { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  fs.symlinkSync(path.join(REAL_REPO_DIR, "mcp"), path.join(repoDir, "mcp"));
  fs.writeFileSync(
    path.join(repoDir, "agents/reviewer.md"),
    "---\nname: reviewer\ndescription: Peer reviewer.\n---\n# Role: Reviewer\nRead-only."
  );
  fs.writeFileSync(
    path.join(repoDir, "personas/reviewer.md"),
    "# Default Reviewer\n- Sharp and fair."
  );
  fs.writeFileSync(
    path.join(repoDir, "skills/xtack-ticket/SKILL.md"),
    "---\nname: xtack-ticket\ndescription: Fetch task.\n---\n# xtack-ticket"
  );

  const certPath = path.join(root, "client.pem");
  const keyPath = path.join(root, "client.key");
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-nodes",
    "-subj",
    "/CN=xtack-ui-test",
  ]);

  const arcrcPath = path.join(root, ".arcrc");
  fs.writeFileSync(
    arcrcPath,
    JSON.stringify({
      hosts: { "https://phab.internal/api/": { token: "cli-supersecret999" } },
    })
  );

  fs.writeFileSync(
    path.join(installDir, "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        "xtack-phabricator": { command: "node", args: ["phab.js"] },
        "xtack-grafana": {
          command: "node",
          args: ["grafana.js"],
          env: {
            GRAFANA_URL: "https://grafana.internal",
            GRAFANA_CERT_PATH: certPath,
            GRAFANA_KEY_PATH: keyPath,
          },
        },
      },
    })
  );

  fs.writeFileSync(
    path.join(workspaceDir, "ticket_T123.md"),
    "# T123: Fix login\n\n- Check edge case\n"
  );
  fs.writeFileSync(path.join(workspaceDir, "AGENTS.md"), "# Secret workspace file");

  return { root, repoDir, installDir, workspaceDir, arcrcPath, certPath, keyPath };
}

test("static UI assets return 200 with expected content types", async () => {
  const fx = setupFixture();
  try {
    const handler = createAppHandler({
      repoDir: fx.repoDir,
      uiDir: REAL_UI_DIR,
      installDir: fx.installDir,
      arcrcPath: fx.arcrcPath,
      env: {},
    });

    const html = await invoke(handler, "GET", "/");
    assert.equal(html.status, 200);
    assert.match(html.headers["Content-Type"], /text\/html/);
    assert.match(html.text, /xtack Workbench/);

    const css = await invoke(handler, "GET", "/styles.css");
    assert.equal(css.status, 200);
    assert.match(css.headers["Content-Type"], /text\/css/);

    const js = await invoke(handler, "GET", "/app.js");
    assert.equal(js.status, 200);
    assert.match(js.headers["Content-Type"], /javascript/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("GET /api/status inspects cert expiry and redacts Phabricator token", async () => {
  const fx = setupFixture();
  try {
    let nowMs = Date.now();
    const handler = createAppHandler({
      repoDir: fx.repoDir,
      uiDir: REAL_UI_DIR,
      installDir: fx.installDir,
      arcrcPath: fx.arcrcPath,
      env: {},
      nowFn: () => nowMs,
    });

    const okRes = await invoke(handler, "GET", "/api/status");
    assert.equal(okRes.status, 200);
    const okData = okRes.json();
    assert.equal(okData.grafana.cert.state, "valid");
    assert.ok(okData.grafana.cert.remainingMinutes > 120);
    assert.equal(okData.phabricator.configured, true);
    assert.equal(okData.phabricator.tokenPrefix, "cli-");
    assert.doesNotMatch(okRes.text, /supersecret999/);
    assert.equal(okData.skills[0].command, "/xtack-ticket");

    // Advance clock past 1-day cert validity.
    nowMs = Date.now() + 3 * 24 * 60 * 60 * 1000;
    const expRes = await invoke(handler, "GET", "/api/status");
    assert.equal(expRes.json().grafana.cert.state, "expired");
    assert.equal(inspectCert("/nonexistent.pem").state, "missing");
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("POST /api/config/grafana validates inputs and preserves sibling servers", async () => {
  const fx = setupFixture();
  try {
    const handler = createAppHandler({
      repoDir: fx.repoDir,
      uiDir: REAL_UI_DIR,
      installDir: fx.installDir,
      arcrcPath: fx.arcrcPath,
      env: {},
    });

    const bad = await invoke(handler, "POST", "/api/config/grafana", {
      GRAFANA_URL: "ftp://invalid.local",
      GRAFANA_TOKEN: "tok",
    });
    assert.equal(bad.status, 400);

    const saved = await invoke(handler, "POST", "/api/config/grafana", {
      GRAFANA_URL: "https://grafana.example.com/",
      GRAFANA_CERT_PATH: fx.certPath,
      GRAFANA_KEY_PATH: fx.keyPath,
      GRAFANA_ORG: "org-b",
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json().grafana.defaultOrg, "org-b");

    const diskCfg = JSON.parse(
      fs.readFileSync(path.join(fx.installDir, "mcp_config.json"), "utf8")
    );
    assert.deepEqual(diskCfg.mcpServers["xtack-phabricator"], {
      command: "node",
      args: ["phab.js"],
    });
    assert.equal(
      diskCfg.mcpServers["xtack-grafana"].env.GRAFANA_URL,
      "https://grafana.example.com"
    );
    assert.equal(diskCfg.mcpServers["xtack-grafana"].env.GRAFANA_ORG, "org-b");
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("roles and personas CRUD manages personas.local safely", async () => {
  const fx = setupFixture();
  try {
    const handler = createAppHandler({
      repoDir: fx.repoDir,
      uiDir: REAL_UI_DIR,
      installDir: fx.installDir,
      arcrcPath: fx.arcrcPath,
      env: {},
    });

    const badRole = await invoke(handler, "PUT", "/api/personas/..%2Fetc%2Fpasswd", {
      content: "x",
    });
    assert.equal(badRole.status, 400);

    const putRes = await invoke(handler, "PUT", "/api/personas/reviewer", {
      content: "# Local EM Override\n- Focus on delivery risk.",
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.json().roles[0].hasOverride, true);
    assert.equal(
      fs.existsSync(path.join(fx.repoDir, "personas.local/reviewer.md")),
      true
    );

    const delRes = await invoke(handler, "DELETE", "/api/personas/reviewer");
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json().roles[0].hasOverride, false);
    assert.equal(
      fs.existsSync(path.join(fx.repoDir, "personas.local/reviewer.md")),
      false
    );
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("tickets endpoints list ticket_*.md and block path traversal", async () => {
  const fx = setupFixture();
  try {
    const handler = createAppHandler({
      repoDir: fx.repoDir,
      uiDir: REAL_UI_DIR,
      installDir: fx.installDir,
      arcrcPath: fx.arcrcPath,
      defaultWorkspaceDir: fx.workspaceDir,
      env: {},
    });

    const listRes = await invoke(handler, "GET", "/api/tickets");
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json().tickets.length, 1);
    assert.equal(listRes.json().tickets[0].name, "ticket_T123.md");

    const fileRes = await invoke(
      handler,
      "GET",
      `/api/tickets/file?name=ticket_T123.md`
    );
    assert.equal(fileRes.status, 200);
    assert.match(fileRes.json().content, /Fix login/);

    const traversal = await invoke(
      handler,
      "GET",
      "/api/tickets/file?name=..%2FAGENTS.md"
    );
    assert.equal(traversal.status, 400);

    const nonTicket = await invoke(
      handler,
      "GET",
      "/api/tickets/file?name=AGENTS.md"
    );
    assert.equal(nonTicket.status, 400);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
