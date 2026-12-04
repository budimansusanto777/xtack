import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAppHandler,
  inspectCert,
  parseGhAuthStatus,
} from "../server.mjs";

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
  fs.mkdirSync(path.join(repoDir, "skills/xtack-god-mode"), { recursive: true });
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
    path.join(repoDir, "skills/xtack-god-mode/SKILL.md"),
    "---\nname: xtack-god-mode\ndescription: Orchestrate workflow.\n---\n# xtack-god-mode"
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
  fs.writeFileSync(
    path.join(workspaceDir, "ticket-gh-42.md"),
    "# gh-42: Rate limit login\n\n- Cap retries\n"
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
    assert.equal(okData.skills[0].command, "/xtack-god-mode");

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

test("tickets endpoints list ticket-*.md and ticket_*.md and block path traversal", async () => {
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
    const ticketNames = listRes.json().tickets.map((t) => t.name).sort();
    assert.deepEqual(ticketNames, ["ticket-gh-42.md", "ticket_T123.md"]);

    const fileRes = await invoke(
      handler,
      "GET",
      `/api/tickets/file?name=ticket_T123.md`
    );
    assert.equal(fileRes.status, 200);
    assert.match(fileRes.json().content, /Fix login/);

    const dashFileRes = await invoke(
      handler,
      "GET",
      `/api/tickets/file?name=ticket-gh-42.md`
    );
    assert.equal(dashFileRes.status, 200);
    assert.match(dashFileRes.json().content, /Rate limit login/);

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

test("PR reviews endpoints manage saved reviews and post inline drafts or publish", async () => {
  const fx = setupFixture();
  const reviewsDir = path.join(fx.installDir, "reviews");
  fs.mkdirSync(reviewsDir, { recursive: true });
  fs.writeFileSync(
    path.join(reviewsDir, "D182340.json"),
    JSON.stringify({
      revisionId: "D182340",
      diffId: 9901,
      title: "Add trust level check",
      uri: "https://phab.internal/D182340",
      createdAt: "2026-12-02T08:00:00Z",
      overview: "Adds trust-level lookup behind feature flag.",
      findings: [
        {
          id: "f1",
          level: "blocking",
          title: "Global flag vs incremental rollout",
          filePath: "src/Service.java",
          lineNumber: 168,
          isNewFile: true,
          content: "Gate read per actor.",
          selected: true,
        },
        {
          id: "f2",
          level: "nit",
          title: "Unused import",
          filePath: "src/Service.java",
          lineNumber: 11,
          isNewFile: true,
          content: "Remove unused import.",
          selected: false,
        },
        {
          id: "f3",
          level: "design",
          title: "Missing test plan",
          filePath: null,
          lineNumber: null,
          isNewFile: true,
          content: "List executed test cases.",
          selected: true,
        },
      ],
    })
  );

  const conduitCalls = [];
  let closedCount = 0;
  try {
    const handler = createAppHandler({
      repoDir: fx.repoDir,
      uiDir: REAL_UI_DIR,
      installDir: fx.installDir,
      reviewsDir,
      arcrcPath: fx.arcrcPath,
      env: {},
      phabClientFactory: () => ({
        async call(method, params) {
          conduitCalls.push({ method, params });
          return {};
        },
        close() {
          closedCount += 1;
        },
      }),
    });

    const listRes = await invoke(handler, "GET", "/api/reviews");
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json().reviews.length, 1);
    assert.deepEqual(listRes.json().reviews[0].counts, {
      high: 1,
      medium: 1,
      low: 1,
    });

    const badRev = await invoke(handler, "GET", "/api/reviews/..%2Fsecret");
    assert.equal(badRev.status, 400);

    const getRes = await invoke(handler, "GET", "/api/reviews/D182340");
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json().findings[0].level, "high");

    const draftRes = await invoke(handler, "POST", "/api/reviews/D182340/post", {
      mode: "draft",
      includeOverview: true,
    });
    assert.equal(draftRes.status, 200);
    assert.equal(draftRes.json().ok, true);
    assert.equal(draftRes.json().published, false);
    assert.equal(draftRes.json().deleted, false);
    assert.equal(fs.existsSync(path.join(reviewsDir, "D182340.json")), true);
    assert.equal(conduitCalls.length, 1);
    assert.equal(conduitCalls[0].method, "differential.createinline");
    assert.deepEqual(conduitCalls[0].params, {
      revisionID: 182340,
      diffID: 9901,
      filePath: "src/Service.java",
      isNewFile: true,
      lineNumber: 168,
      content: "Gate read per actor.",
    });
    assert.match(draftRes.json().generalText, /List executed test cases/);

    conduitCalls.length = 0;
    const pubRes = await invoke(handler, "POST", "/api/reviews/D182340/post", {
      mode: "publish",
      includeOverview: true,
    });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.json().published, true);
    assert.equal(pubRes.json().deleted, true);
    assert.equal(pubRes.json().review, null);
    assert.equal(fs.existsSync(path.join(reviewsDir, "D182340.json")), false);
    assert.deepEqual(
      conduitCalls.map((c) => c.method),
      ["differential.createinline", "differential.createcomment"]
    );
    assert.equal(conduitCalls[1].params.attach_inlines, true);
    assert.equal(conduitCalls[1].params.revision_id, 182340);
    assert.match(conduitCalls[1].params.message, /Adds trust-level lookup/);
    assert.match(conduitCalls[1].params.message, /\[MEDIUM\]/);
    assert.equal(closedCount, 2);

    const afterPubGet = await invoke(handler, "GET", "/api/reviews/D182340");
    assert.equal(afterPubGet.status, 404);

    fs.writeFileSync(
      path.join(reviewsDir, "D182341.json"),
      JSON.stringify({ revisionId: "D182341", diffId: 9902, findings: [] })
    );
    const delRes = await invoke(handler, "DELETE", "/api/reviews/D182341");
    assert.equal(delRes.status, 200);
    assert.deepEqual(delRes.json(), { deleted: true, revisionId: "D182341" });
    assert.equal(fs.existsSync(path.join(reviewsDir, "D182341.json")), false);

    const delAgain = await invoke(handler, "DELETE", "/api/reviews/D182341");
    assert.equal(delAgain.status, 404);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("GitHub PR reviews endpoints normalize findings and post pending or published reviews", async () => {
  const fx = setupFixture();
  const reviewsDir = path.join(fx.installDir, "reviews");
  fs.mkdirSync(reviewsDir, { recursive: true });
  fs.writeFileSync(
    path.join(reviewsDir, "gh-acme-app-42.json"),
    JSON.stringify({
      schemaVersion: 1,
      provider: "github",
      revisionId: "gh-acme-app-42",
      repo: "acme/app",
      prNumber: 42,
      title: "Enforce token check",
      uri: "https://github.com/acme/app/pull/42",
      createdAt: "2026-12-03T10:00:00Z",
      overview: "Needs stricter expiry validation.",
      findings: [
        {
          id: "g1",
          level: "high",
          title: "Missing expiry check",
          filePath: "src/auth.ts",
          startLine: 10,
          lineNumber: 14,
          side: "RIGHT",
          content: "Reject tokens past exp.",
          selected: true,
        },
        {
          id: "g2",
          level: "medium",
          title: "Add unit test",
          filePath: null,
          lineNumber: null,
          content: "Add expired token test.",
          selected: true,
        },
      ],
    })
  );

  const ghCalls = [];
  let failPending = false;
  try {
    const handler = createAppHandler({
      repoDir: fx.repoDir,
      uiDir: REAL_UI_DIR,
      installDir: fx.installDir,
      reviewsDir,
      arcrcPath: fx.arcrcPath,
      env: {},
      githubClientFactory: () => ({
        async getPrHeadSha(repo, prNumber) {
          ghCalls.push({ op: "sha", repo, prNumber });
          return "deadbeef1234";
        },
        async createReview(repo, prNumber, payload) {
          ghCalls.push({ op: "createReview", repo, prNumber, payload });
          if (failPending) {
            throw new Error("User can only have one pending review per pull request");
          }
          return { id: 881 };
        },
      }),
    });

    const listRes = await invoke(handler, "GET", "/api/reviews");
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json().reviews.length, 1);
    assert.equal(listRes.json().reviews[0].provider, "github");
    assert.equal(listRes.json().reviews[0].repo, "acme/app");
    assert.equal(listRes.json().reviews[0].prNumber, 42);

    const getRes = await invoke(handler, "GET", "/api/reviews/gh-acme-app-42");
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json().schemaVersion, 1);
    assert.equal(getRes.json().findings[0].startLine, 10);
    assert.equal(getRes.json().findings[0].side, "RIGHT");

    const draftRes = await invoke(
      handler,
      "POST",
      "/api/reviews/gh-acme-app-42/post",
      { mode: "draft", includeOverview: true }
    );
    assert.equal(draftRes.status, 200);
    assert.equal(draftRes.json().ok, true);
    assert.equal(draftRes.json().provider, "github");
    assert.equal(draftRes.json().published, false);
    assert.equal(draftRes.json().ghReviewId, 881);
    assert.equal(ghCalls.length, 2);
    assert.equal(ghCalls[0].op, "sha");
    assert.equal(ghCalls[1].payload.commit_id, "deadbeef1234");
    assert.equal(ghCalls[1].payload.event, undefined);
    assert.deepEqual(ghCalls[1].payload.comments, [
      {
        path: "src/auth.ts",
        line: 14,
        side: "RIGHT",
        start_line: 10,
        start_side: "RIGHT",
        body: "Reject tokens past exp.",
      },
    ]);

    const badEvent = await invoke(
      handler,
      "POST",
      "/api/reviews/gh-acme-app-42/post",
      { mode: "publish", event: "MERGE" }
    );
    assert.equal(badEvent.status, 400);

    failPending = true;
    const conflictRes = await invoke(
      handler,
      "POST",
      "/api/reviews/gh-acme-app-42/post",
      { mode: "draft" }
    );
    assert.equal(conflictRes.status, 409);

    failPending = false;
    ghCalls.length = 0;
    const pubRes = await invoke(
      handler,
      "POST",
      "/api/reviews/gh-acme-app-42/post",
      { mode: "publish", event: "REQUEST_CHANGES", includeOverview: true }
    );
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.json().published, true);
    assert.equal(pubRes.json().deleted, true);
    assert.equal(pubRes.json().event, "REQUEST_CHANGES");
    assert.equal(ghCalls.length, 1);
    assert.equal(ghCalls[0].payload.event, "REQUEST_CHANGES");
    assert.match(ghCalls[0].payload.body, /Needs stricter expiry validation/);
    assert.match(ghCalls[0].payload.body, /Add expired token test/);
    assert.equal(
      fs.existsSync(path.join(reviewsDir, "gh-acme-app-42.json")),
      false
    );

    fs.writeFileSync(
      path.join(reviewsDir, "gh-acme-app-43.json"),
      JSON.stringify({
        schemaVersion: 1,
        provider: "github",
        revisionId: "gh-acme-app-43",
        repo: "acme/app",
        prNumber: 43,
        findings: [{ id: "g1", level: "high", content: "Check nil.", selected: true }],
      })
    );
    const noGhHandler = createAppHandler({
      repoDir: fx.repoDir,
      uiDir: REAL_UI_DIR,
      installDir: fx.installDir,
      reviewsDir,
      arcrcPath: fx.arcrcPath,
      env: { PATH: "" },
    });
    const missingGhRes = await invoke(
      noGhHandler,
      "POST",
      "/api/reviews/gh-acme-app-43/post",
      { mode: "publish" }
    );
    assert.equal(missingGhRes.status, 500);
    assert.match(missingGhRes.json().error, /GitHub CLI \(gh\) not found in PATH/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("GitHub CLI status parsing and /api/status + /api/test/github endpoints", async () => {
  const sample = [
    "github.com",
    "  ✓ Logged in to github.com account alice (keyring)",
    "  - Active account: false",
    "  - Git operations protocol: https",
    "  - Token: gho_secret_should_never_leak",
    "  - Token scopes: 'repo'",
    "  ✓ Logged in to github.com account bob (keyring)",
    "  - Active account: true",
    "  - Git operations protocol: ssh",
    "  - Token: gho_secret_active",
    "  - Token scopes: 'admin:public_key', 'read:org', 'repo'",
  ].join("\n");

  const parsed = parseGhAuthStatus(sample);
  assert.deepEqual(parsed, {
    host: "github.com",
    account: "bob",
    protocol: "ssh",
    scopes: ["admin:public_key", "read:org", "repo"],
  });
  assert.equal(parseGhAuthStatus("You are not logged into any GitHub hosts."), null);

  const fx = setupFixture();
  try {
    const missingHandler = createAppHandler({
      repoDir: fx.repoDir,
      uiDir: REAL_UI_DIR,
      installDir: fx.installDir,
      arcrcPath: fx.arcrcPath,
      env: { PATH: "" },
    });
    const htmlRes = await invoke(missingHandler, "GET", "/");
    assert.match(htmlRes.text, /id="gh-badge"/);
    assert.match(htmlRes.text, /id="btn-test-gh"/);

    const statusMissing = await invoke(missingHandler, "GET", "/api/status");
    assert.equal(statusMissing.status, 200);
    assert.equal(statusMissing.json().github.installed, false);
    assert.equal(statusMissing.json().github.authenticated, false);

    const testMissing = await invoke(missingHandler, "POST", "/api/test/github", {});
    assert.equal(testMissing.status, 200);
    assert.equal(testMissing.json().ok, false);
    assert.match(testMissing.json().error, /GitHub CLI \(gh\) not found in PATH/);

    const okHandler = createAppHandler({
      repoDir: fx.repoDir,
      uiDir: REAL_UI_DIR,
      installDir: fx.installDir,
      arcrcPath: fx.arcrcPath,
      env: {},
      githubStatusFn: async () => ({
        installed: true,
        authenticated: true,
        host: "github.com",
        account: "bob",
        protocol: "ssh",
        scopes: ["repo"],
        error: null,
      }),
      githubClientFactory: () => ({
        async getViewer() {
          return { login: "bob", name: "Bob Builder" };
        },
      }),
    });
    const statusOk = await invoke(okHandler, "GET", "/api/status");
    assert.equal(statusOk.status, 200);
    assert.equal(statusOk.json().github.authenticated, true);
    assert.equal(statusOk.json().github.account, "bob");

    const testOk = await invoke(okHandler, "POST", "/api/test/github", {});
    assert.equal(testOk.status, 200);
    assert.equal(testOk.json().ok, true);
    assert.equal(testOk.json().user.login, "bob");
    assert.equal(testOk.json().user.name, "Bob Builder");
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("GCP ADC status and /api/test/gcp endpoint report credentials safely", async () => {
  const fx = setupFixture();
  try {
    const htmlRes = await invoke(
      createAppHandler({
        repoDir: fx.repoDir,
        uiDir: REAL_UI_DIR,
        installDir: fx.installDir,
        arcrcPath: fx.arcrcPath,
        homeDir: fx.root,
        env: {},
      }),
      "GET",
      "/"
    );
    assert.match(htmlRes.text, /id="gcp-badge"/);
    assert.match(htmlRes.text, /id="btn-test-gcp"/);

    const gcloudDir = path.join(fx.root, ".config", "gcloud");
    fs.mkdirSync(gcloudDir, { recursive: true });
    fs.writeFileSync(
      path.join(gcloudDir, "application_default_credentials.json"),
      JSON.stringify({
        type: "authorized_user",
        client_id: "cid",
        client_secret: "csec-secret",
        refresh_token: "rtok-secret",
        quota_project_id: "example-prod",
      })
    );

    const handler = createAppHandler({
      repoDir: fx.repoDir,
      uiDir: REAL_UI_DIR,
      installDir: fx.installDir,
      arcrcPath: fx.arcrcPath,
      homeDir: fx.root,
      env: {},
      gcpClientFactory: () => ({
        async listProjects() {
          return { projects: [{ projectId: "example-prod" }] };
        },
      }),
    });

    const statusRes = await invoke(handler, "GET", "/api/status");
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json().gcp.configured, true);
    assert.equal(statusRes.json().gcp.source, "authorized_user");
    assert.equal(statusRes.json().gcp.projectId, "example-prod");
    assert.doesNotMatch(statusRes.text, /rtok-secret|csec-secret/);

    const testRes = await invoke(handler, "POST", "/api/test/gcp", {});
    assert.equal(testRes.status, 200);
    assert.equal(testRes.json().ok, true);
    assert.equal(testRes.json().projects[0].projectId, "example-prod");
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("plugin status checker and /api/plugin/sync preserve existing Grafana config", async () => {
  const fx = setupFixture();
  try {
    // Copy install-antigravity.sh and remaining root files expected by the script into fx.repoDir.
    fs.mkdirSync(path.join(fx.repoDir, "scripts"), { recursive: true });
    fs.copyFileSync(
      path.join(REAL_REPO_DIR, "scripts/install-antigravity.sh"),
      path.join(fx.repoDir, "scripts/install-antigravity.sh")
    );
    fs.mkdirSync(path.join(fx.repoDir, "rules"), { recursive: true });
    fs.writeFileSync(path.join(fx.repoDir, "plugin.json"), '{"name":"xtack"}\n');
    fs.writeFileSync(path.join(fx.repoDir, "README.md"), "# xtack\n");

    const handler = createAppHandler({
      repoDir: fx.repoDir,
      uiDir: REAL_UI_DIR,
      installDir: fx.installDir,
      arcrcPath: fx.arcrcPath,
      homeDir: fx.root,
      env: { PATH: process.env.PATH || "" },
    });

    const before = await invoke(handler, "GET", "/api/status");
    assert.equal(before.status, 200);
    assert.equal(before.json().plugin.ready, false);
    assert.deepEqual(before.json().plugin.missingServers, ["xtack-gcp"]);

    const syncRes = await invoke(handler, "POST", "/api/plugin/sync", {
      skipBuild: true,
    });
    assert.equal(syncRes.status, 200);
    const syncData = syncRes.json();
    assert.equal(syncData.ok, true);
    assert.equal(syncData.status.plugin.ready, true);
    assert.deepEqual(syncData.status.plugin.missingLinks, []);
    assert.deepEqual(syncData.status.plugin.missingServers, []);

    const savedCfg = JSON.parse(
      fs.readFileSync(path.join(fx.installDir, "mcp_config.json"), "utf8")
    );
    assert.equal(
      savedCfg.mcpServers["xtack-grafana"].env.GRAFANA_URL,
      "https://grafana.internal"
    );
    assert.ok(savedCfg.mcpServers["xtack-gcp"]);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
