import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createConduitClient,
  createMtlsAgentProvider,
  filterRawDiffByFiles,
  httpsPostForm,
  MAX_RAW_DIFF_CHARS,
  MAX_RESPONSE_BYTES,
  normalizeApiUrl,
  parsePhabId,
  resolveConduitConfig,
  summarizeRawDiff,
} from "../src/conduit.js";

test("parsePhabId handles prefixed and numeric IDs and rejects invalid values", () => {
  assert.equal(parsePhabId("T123", "T"), 123);
  assert.equal(parsePhabId("t456", "T"), 456);
  assert.equal(parsePhabId("789", "T"), 789);
  assert.equal(parsePhabId("D42", "D"), 42);

  assert.throws(() => parsePhabId("D123", "T"), /Invalid Phabricator T ID/);
  assert.throws(() => parsePhabId("0", "T"), /Invalid Phabricator T ID/);
  assert.throws(() => parsePhabId("-5", "D"), /Invalid Phabricator D ID/);
  assert.throws(() => parsePhabId("abc", "T"), /Invalid Phabricator T ID/);
});

test("normalizeApiUrl normalizes trailing slashes and /api/ suffix", () => {
  assert.equal(
    normalizeApiUrl("https://phab.internal"),
    "https://phab.internal/api/"
  );
  assert.equal(
    normalizeApiUrl("https://phab.internal/"),
    "https://phab.internal/api/"
  );
  assert.equal(
    normalizeApiUrl("https://phab.internal/api"),
    "https://phab.internal/api/"
  );
  assert.equal(
    normalizeApiUrl("https://phab.internal/api/"),
    "https://phab.internal/api/"
  );
});

test("resolveConduitConfig reads env vars and .arcrc hosts safely", () => {
  const fromEnv = resolveConduitConfig(
    { PHABRICATOR_URL: "https://phab.internal", PHABRICATOR_TOKEN: "api-env" },
    "/nonexistent/.arcrc"
  );
  assert.deepEqual(fromEnv, {
    apiUrl: "https://phab.internal/api/",
    token: "api-env",
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xtack-arcrc-"));
  try {
    const singlePath = path.join(tmpDir, "single.arcrc");
    fs.writeFileSync(
      singlePath,
      JSON.stringify({
        hosts: { "https://phab.one/api/": { token: "cli-one" } },
      })
    );
    assert.deepEqual(resolveConduitConfig({}, singlePath), {
      apiUrl: "https://phab.one/api/",
      token: "cli-one",
    });

    const multiPath = path.join(tmpDir, "multi.arcrc");
    fs.writeFileSync(
      multiPath,
      JSON.stringify({
        hosts: {
          "https://phab.one/api/": { token: "cli-one" },
          "https://phab.two/api/": { token: "cli-two" },
        },
      })
    );
    assert.throws(
      () => resolveConduitConfig({}, multiPath),
      /Multiple Phabricator hosts found/
    );
    assert.deepEqual(
      resolveConduitConfig({ PHABRICATOR_URL: "https://phab.two" }, multiPath),
      {
        apiUrl: "https://phab.two/api/",
        token: "cli-two",
      }
    );

    const emptyPath = path.join(tmpDir, "empty.arcrc");
    fs.writeFileSync(emptyPath, JSON.stringify({ hosts: {} }));
    assert.throws(
      () => resolveConduitConfig({}, emptyPath),
      /No host tokens found/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createConduitClient.call sends Conduit form payload and redacts token on error", async () => {
  const requests: Array<{ url: string; body: string }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: String(init?.body ?? ""),
    });
    return new Response(
      JSON.stringify({
        result: null,
        error_code: "ERR-CONDUIT-CORE",
        error_info: "Rejected token secret-token-123",
      }),
      { status: 200 }
    );
  };

  const client = createConduitClient(
    { apiUrl: "https://phab.internal", token: "secret-token-123" },
    fakeFetch
  );

  await assert.rejects(
    () => client.call("maniphest.search", { limit: 5 }),
    (err: Error) => {
      assert.match(err.message, /ERR-CONDUIT-CORE/);
      assert.doesNotMatch(err.message, /secret-token-123/);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    }
  );

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://phab.internal/api/maniphest.search");
  const parsedBody = new URLSearchParams(requests[0].body);
  assert.equal(parsedBody.get("output"), "json");
  assert.deepEqual(JSON.parse(parsedBody.get("params") ?? "{}"), {
    __conduit__: { token: "secret-token-123" },
    limit: 5,
  });
});

test("getDiff resolves numeric diffID before calling differential.getrawdiff", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const method = String(input).split("/api/")[1];
    const params = JSON.parse(
      new URLSearchParams(String(init?.body ?? "")).get("params") ?? "{}"
    ) as Record<string, unknown>;
    calls.push({ method, params });

    if (method === "differential.revision.search") {
      return new Response(
        JSON.stringify({
          result: {
            data: [
              {
                id: 99,
                phid: "PHID-DREV-99",
                fields: { diffPHID: "PHID-DIFF-555" },
              },
            ],
          },
          error_code: null,
          error_info: null,
        })
      );
    }
    if (method === "transaction.search") {
      return new Response(
        JSON.stringify({
          result: { data: [{ id: 1, type: "comment" }] },
          error_code: null,
          error_info: null,
        })
      );
    }
    if (method === "differential.diff.search") {
      return new Response(
        JSON.stringify({
          result: { data: [{ id: 777, phid: "PHID-DIFF-555" }] },
          error_code: null,
          error_info: null,
        })
      );
    }
    if (method === "differential.getrawdiff") {
      return new Response(
        JSON.stringify({
          result: "diff --git a/foo.ts b/foo.ts",
          error_code: null,
          error_info: null,
        })
      );
    }
    throw new Error(`Unexpected method ${method}`);
  };

  const client = createConduitClient(
    { apiUrl: "https://phab.internal/api/", token: "cli-test" },
    fakeFetch
  );

  const result = await client.getDiff("D99", true);
  assert.deepEqual(
    calls.map((c) => c.method),
    [
      "differential.revision.search",
      "transaction.search",
      "differential.diff.search",
      "differential.getrawdiff",
    ]
  );
  assert.equal(calls[3].params.diffID, 777);
  assert.equal(result.diffId, 777);
  assert.equal(result.rawDiff, "diff --git a/foo.ts b/foo.ts");
  assert.equal(result.comments.length, 1);
});

test("resolveConduitConfig reads https.user-cert and https.user-key with ~/ expansion", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xtack-phab-tls-"));
  try {
    const arcrcPath = path.join(tmpDir, ".arcrc");
    fs.writeFileSync(
      arcrcPath,
      JSON.stringify({
        config: {
          "https.user-cert": "~/certs/client.pem",
          "https.user-key": "~/certs/client.key",
        },
        hosts: { "https://phab.internal/api/": { token: "cli-one" } },
      })
    );

    const cfg = resolveConduitConfig({}, arcrcPath);
    assert.equal(cfg.certPath, path.join(os.homedir(), "certs/client.pem"));
    assert.equal(cfg.keyPath, path.join(os.homedir(), "certs/client.key"));

    assert.throws(
      () =>
        resolveConduitConfig(
          { PHABRICATOR_URL: "https://phab.internal", PHABRICATOR_TOKEN: "tok", PHABRICATOR_CERT_PATH: "/only/cert.pem" },
          "/nonexistent/.arcrc"
        ),
      /Both Phabricator client cert and key paths/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createConduitClient reports actionable errors on 302 SSO redirects and HTML responses", async () => {
  const redirectClient = createConduitClient(
    { apiUrl: "https://phab.internal", token: "cli-test" },
    async () =>
      new Response("<html>302</html>", {
        status: 302,
        headers: { location: "https://phab.internal/-/infra/vouch/login?secret=1" },
      })
  );

  await assert.rejects(
    () => redirectClient.call("user.whoami"),
    /HTTP 302 \(redirected to https:\/\/phab\.internal\/-\/infra\/vouch\/login\).*mTLS client certificate/
  );

  const htmlClient = createConduitClient(
    { apiUrl: "https://phab.internal", token: "cli-test" },
    async () => new Response("<!doctype html><html>login</html>", { status: 200 })
  );

  await assert.rejects(
    () => htmlClient.call("user.whoami"),
    /returned non-JSON response \(HTTP 200\).*mTLS client certificate/
  );
});

test("createMtlsAgentProvider reloads on mtime change and rejects expired certs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xtack-phab-mtls-"));
  const certPath = path.join(tmpDir, "client.pem");
  const keyPath = path.join(tmpDir, "client.key");

  try {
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
      "/CN=xtack-phab-1",
    ]);

    let nowMs = Date.now();
    const provider = createMtlsAgentProvider(
      certPath,
      keyPath,
      undefined,
      () => nowMs
    );
    const agent1 = provider.getAgent();
    assert.equal(provider.getAgent(), agent1);

    const nextTime = new Date(Date.now() + 5000);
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
      "/CN=xtack-phab-2",
    ]);
    fs.utimesSync(certPath, nextTime, nextTime);
    fs.utimesSync(keyPath, nextTime, nextTime);

    const agent2 = provider.getAgent();
    assert.notEqual(agent2, agent1);

    nowMs = Date.now() + 3 * 24 * 60 * 60 * 1000;
    assert.throws(
      () => provider.getAgent(),
      /Phabricator client certificate expired/
    );
    provider.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function fakeConduit(
  handlers: Record<string, (params: Record<string, unknown>) => unknown>
) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const method = String(input).split("/api/")[1];
    const params = JSON.parse(
      new URLSearchParams(String(init?.body ?? "")).get("params") ?? "{}"
    ) as Record<string, unknown>;
    calls.push({ method, params });
    const handler = handlers[method];
    if (!handler) throw new Error(`Unexpected method ${method}`);
    return new Response(
      JSON.stringify({ result: handler(params), error_code: null, error_info: null })
    );
  };
  return { calls, fakeFetch };
}

test("createTask is two-phase: preview without token never calls maniphest.edit", async () => {
  let existingTasks: Array<Record<string, unknown>> = [];
  const { calls, fakeFetch } = fakeConduit({
    "maniphest.search": () => ({ data: existingTasks }),
    "maniphest.edit": () => ({ object: { id: 5012, phid: "PHID-TASK-5012" } }),
  });
  const client = createConduitClient(
    { apiUrl: "https://phab.internal/api/", token: "cli-test" },
    fakeFetch
  );

  await assert.rejects(
    () => client.createTask({ title: "   ", description: "Body" }),
    /Task title cannot be empty/
  );
  await assert.rejects(
    () => client.createTask({ title: "Title", description: " " }),
    /Task description cannot be empty/
  );

  const draft = {
    title: "Fix checkout nil tax",
    description: "## Summary\nGuard missing tax row.",
    priority: "high",
    projectPhids: ["PHID-PROJ-1", " "],
    ownerPhid: "PHID-USER-2",
  };

  // Phase 1: preview only.
  const preview = await client.createTask(draft);
  assert.ok("preview" in preview && preview.preview);
  assert.equal(preview.created, false);
  assert.equal(preview.duplicateFound, false);
  assert.deepEqual(preview.task, {
    title: "Fix checkout nil tax",
    description: "## Summary\nGuard missing tax row.",
    priority: "high",
    ownerPhid: "PHID-USER-2",
    projectPhids: ["PHID-PROJ-1"],
    parentPhid: null,
    allowDuplicate: false,
  });
  assert.match(preview.confirmToken ?? "", /^[0-9a-f]{32}\.[0-9a-f]{64}$/);
  assert.deepEqual(calls.map((c) => c.method), ["maniphest.search"]);

  // Tampered payload with the old token: refused, no write.
  calls.length = 0;
  await assert.rejects(
    () =>
      client.createTask({
        ...draft,
        title: "Fix checkout nil tax (edited)",
        confirmToken: preview.confirmToken!,
      }),
    /confirm_token does not match/
  );
  await assert.rejects(
    () => client.createTask({ ...draft, confirmToken: "deadbeef" }),
    /confirm_token does not match/
  );
  assert.equal(calls.length, 0);

  // A token from another server process (different secret) is refused.
  const otherClient = createConduitClient(
    { apiUrl: "https://phab.internal/api/", token: "cli-test" },
    fakeFetch
  );
  await assert.rejects(
    () => otherClient.createTask({ ...draft, confirmToken: preview.confirmToken! }),
    /confirm_token does not match/
  );
  assert.equal(calls.length, 0);

  // Phase 2: valid token, same payload -> created.
  const created = await client.createTask({
    ...draft,
    confirmToken: preview.confirmToken!,
  });
  assert.deepEqual(created, {
    created: true,
    duplicateFound: false,
    id: 5012,
    taskId: "T5012",
    phid: "PHID-TASK-5012",
    title: "Fix checkout nil tax",
    uri: "https://phab.internal/T5012",
  });
  assert.deepEqual(calls.map((c) => c.method), ["maniphest.search", "maniphest.edit"]);
  assert.deepEqual(calls[1].params.transactions, [
    { type: "title", value: "Fix checkout nil tax" },
    { type: "description", value: "## Summary\nGuard missing tax row." },
    { type: "priority", value: "high" },
    { type: "owner", value: "PHID-USER-2" },
    { type: "projects.add", value: ["PHID-PROJ-1"] },
  ]);

  // Duplicate found: preview withholds the token.
  calls.length = 0;
  existingTasks = [
    { id: 5012, phid: "PHID-TASK-5012", fields: { name: "fix checkout nil tax" } },
  ];
  const dupPreview = await client.createTask({
    title: "Fix checkout nil tax",
    description: "Retry after timeout",
  });
  assert.ok("preview" in dupPreview);
  assert.equal(dupPreview.duplicateFound, true);
  assert.equal(dupPreview.duplicate?.taskId, "T5012");
  assert.equal(dupPreview.confirmToken, null);
  assert.deepEqual(calls.map((c) => c.method), ["maniphest.search"]);

  // allow_duplicate gets a token and creates on confirm.
  calls.length = 0;
  const forcedDraft = {
    title: "Fix checkout nil tax",
    description: "Explicit second task",
    allowDuplicate: true,
  };
  const forcedPreview = await client.createTask(forcedDraft);
  assert.ok("preview" in forcedPreview && forcedPreview.confirmToken);
  const forced = await client.createTask({
    ...forcedDraft,
    confirmToken: forcedPreview.confirmToken,
  });
  assert.equal(forced.created, true);
  assert.deepEqual(calls.map((c) => c.method), ["maniphest.search", "maniphest.edit"]);
});

test("normalizeApiUrl rejects non-https URLs", () => {
  assert.throws(() => normalizeApiUrl("http://phab.internal"), /must use https/);
  assert.throws(() => normalizeApiUrl("phab.internal"), /Invalid Phabricator URL|must use https/);
  assert.throws(
    () =>
      resolveConduitConfig(
        { PHABRICATOR_URL: "http://phab.internal", PHABRICATOR_TOKEN: "tok" },
        "/nonexistent/.arcrc"
      ),
    /must use https/
  );
  assert.throws(
    () => createConduitClient({ apiUrl: "http://phab.internal", token: "tok" }),
    /must use https/
  );
});

test("getTask follows transaction.search cursor pages with a cap", async () => {
  let pagesServed = 0;
  let infinite = false;
  const { calls, fakeFetch } = fakeConduit({
    "maniphest.search": () => ({ data: [{ id: 7, phid: "PHID-TASK-7" }] }),
    "transaction.search": (params) => {
      pagesServed++;
      const page = Number(params.after ?? 0);
      const last = !infinite && page === 2;
      return {
        data: [{ id: page }],
        cursor: { after: last ? null : String(page + 1) },
      };
    },
  });
  const client = createConduitClient(
    { apiUrl: "https://phab.internal", token: "tok" },
    fakeFetch
  );

  const result = await client.getTask("T7");
  assert.deepEqual(result.comments, [{ id: 0 }, { id: 1 }, { id: 2 }]);
  assert.equal(result.commentsTruncated, false);
  const txCalls = calls.filter((c) => c.method === "transaction.search");
  assert.equal(txCalls[0].params.after, undefined);
  assert.equal(txCalls[1].params.after, "1");
  assert.equal(txCalls[2].params.after, "2");

  infinite = true;
  pagesServed = 0;
  const capped = await client.getTask("T7");
  assert.equal(pagesServed, 10);
  assert.equal(capped.comments.length, 10);
  assert.equal(capped.commentsTruncated, true);
});

const SAMPLE_MULTI_DIFF = [
  "diff --git a/src/Worker.java b/src/Worker.java",
  "index 111..222 100644",
  "--- a/src/Worker.java",
  "+++ b/src/Worker.java",
  "@@ -10,2 +10,3 @@ class Worker {",
  "   void run() {}",
  "+  void stop() {}",
  " }",
  "diff --git a/package-lock.json b/package-lock.json",
  "index 333..444 100644",
  "--- a/package-lock.json",
  "+++ b/package-lock.json",
  "@@ -1,2 +1,1 @@",
  "-old1",
  "-old2",
  "+new1",
  "diff --git a/old/obsolete.txt b/old/obsolete.txt",
  "deleted file mode 100644",
  "--- a/old/obsolete.txt",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-bye",
  "-world",
].join("\n");

test("summarizeRawDiff and filterRawDiffByFiles preserve paths, counts, and exact diff hunks", () => {
  const summary = summarizeRawDiff(SAMPLE_MULTI_DIFF);
  assert.deepEqual(summary, [
    { path: "src/Worker.java", additions: 1, deletions: 0 },
    { path: "package-lock.json", additions: 1, deletions: 2 },
    { path: "old/obsolete.txt", additions: 0, deletions: 2 },
  ]);

  const filtered = filterRawDiffByFiles(SAMPLE_MULTI_DIFF, [
    "b/src/Worker.java",
    "old/obsolete.txt",
  ]);
  assert.deepEqual(filtered.matchedFiles, ["src/Worker.java", "old/obsolete.txt"]);
  assert.match(filtered.rawDiff, /\+  void stop\(\) \{\}/);
  assert.match(filtered.rawDiff, /-bye/);
  assert.doesNotMatch(filtered.rawDiff, /package-lock\.json/);
});

test("getDiff supports summaryOnly and files filter without breaking full rawDiff default", async () => {
  const { fakeFetch } = fakeConduit({
    "differential.revision.search": () => ({
      data: [{ id: 123, phid: "PHID-DREV-123", fields: { diffPHID: "PHID-DIFF-9" } }],
    }),
    "transaction.search": () => ({ data: [], cursor: { after: null } }),
    "differential.diff.search": () => ({ data: [{ id: 9, phid: "PHID-DIFF-9" }] }),
    "differential.getrawdiff": () => SAMPLE_MULTI_DIFF,
  });
  const client = createConduitClient(
    { apiUrl: "https://phab.internal", token: "tok" },
    fakeFetch
  );

  const full = await client.getDiff("D123", true);
  assert.equal(full.rawDiff, SAMPLE_MULTI_DIFF);

  const summaryRes = await client.getDiff("D123", true, { summaryOnly: true });
  assert.equal(summaryRes.rawDiff, null);
  assert.equal(summaryRes.totalFiles, 3);
  assert.equal(summaryRes.fileSummary?.[0].path, "src/Worker.java");

  const filteredRes = await client.getDiff("D123", true, {
    files: ["src/Worker.java"],
  });
  assert.deepEqual(filteredRes.matchedFiles, ["src/Worker.java"]);
  assert.match(filteredRes.rawDiff || "", /void stop/);
  assert.doesNotMatch(filteredRes.rawDiff || "", /package-lock/);
});

test("createTask confirm_token is single-use and each preview issues a fresh token", async () => {
  const { calls, fakeFetch } = fakeConduit({
    "maniphest.search": () => ({ data: [] }),
    "maniphest.edit": () => ({ object: { id: 6001, phid: "PHID-TASK-6001" } }),
  });
  const client = createConduitClient(
    { apiUrl: "https://phab.internal/api/", token: "cli-test" },
    fakeFetch
  );
  const draft = {
    title: "Rotate expiring cert",
    description: "Body",
    allowDuplicate: true,
  };

  const first = await client.createTask(draft);
  const second = await client.createTask(draft);
  assert.ok("preview" in first && first.confirmToken);
  assert.ok("preview" in second && second.confirmToken);
  assert.notEqual(first.confirmToken, second.confirmToken);

  const created = await client.createTask({ ...draft, confirmToken: first.confirmToken });
  assert.equal(created.created, true);

  // Replaying a spent token is refused and never reaches maniphest.edit.
  calls.length = 0;
  await assert.rejects(
    () => client.createTask({ ...draft, confirmToken: first.confirmToken! }),
    /confirm_token was already used; nothing was created.*fresh preview/
  );
  assert.equal(calls.length, 0);

  // Concurrent double use of one token creates at most one task.
  const results = await Promise.allSettled([
    client.createTask({ ...draft, confirmToken: second.confirmToken! }),
    client.createTask({ ...draft, confirmToken: second.confirmToken! }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected").length, 1);
  assert.equal(calls.filter((c) => c.method === "maniphest.edit").length, 1);

  // A fresh preview yields a new token that works once.
  const third = await client.createTask(draft);
  assert.ok("preview" in third && third.confirmToken);
  const again = await client.createTask({ ...draft, confirmToken: third.confirmToken });
  assert.equal(again.created, true);
});

test("getDiff caps rawDiff and reports the original length when truncated", async () => {
  const hugeDiff = `diff --git a/big.txt b/big.txt\n${"+x\n".repeat(100_000)}`;
  let served = hugeDiff;
  const { fakeFetch } = fakeConduit({
    "differential.revision.search": () => ({
      data: [{ id: 5, phid: "PHID-DREV-5", fields: { diffPHID: "PHID-DIFF-5" } }],
    }),
    "transaction.search": () => ({ data: [], cursor: { after: null } }),
    "differential.diff.search": () => ({ data: [{ id: 50, phid: "PHID-DIFF-5" }] }),
    "differential.getrawdiff": () => served,
  });
  const client = createConduitClient(
    { apiUrl: "https://phab.internal", token: "tok" },
    fakeFetch
  );

  const capped = await client.getDiff("D5");
  assert.ok(hugeDiff.length > MAX_RAW_DIFF_CHARS);
  assert.equal(capped.rawDiff?.length, MAX_RAW_DIFF_CHARS);
  assert.equal(capped.rawDiffTruncated, true);
  assert.equal(capped.rawDiffOriginalLength, hugeDiff.length);

  served = "diff --git a/foo.ts b/foo.ts";
  const small = await client.getDiff("D5");
  assert.equal(small.rawDiff, served);
  assert.equal(small.rawDiffTruncated, undefined);
});

test("Conduit fetch responses larger than MAX_RESPONSE_BYTES are rejected", async () => {
  const client = createConduitClient(
    { apiUrl: "https://phab.internal", token: "tok" },
    async () => new Response("x".repeat(MAX_RESPONSE_BYTES + 1), { status: 200 })
  );
  await assert.rejects(
    () => client.call("user.whoami"),
    new RegExp(`user\\.whoami request failed: response exceeded ${MAX_RESPONSE_BYTES} bytes`)
  );
});

async function withLocalHttpsServer(
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
  fn: (baseUrl: string, agent: https.Agent) => Promise<void>
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xtack-phab-https-"));
  const certPath = path.join(tmpDir, "server.pem");
  const keyPath = path.join(tmpDir, "server.key");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-keyout", keyPath, "-out", certPath,
      "-days", "1", "-nodes", "-subj", "/CN=localhost"],
    { stdio: "ignore" }
  );
  const server = https.createServer(
    { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) },
    handler
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  // Test-only agent for the self-signed local certificate.
  const agent = new https.Agent({ rejectUnauthorized: false });
  try {
    await fn(`https://127.0.0.1:${port}`, agent);
  } finally {
    agent.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test("httpsPostForm aborts responses over the byte cap and enforces a total deadline", async () => {
  await withLocalHttpsServer(
    (req, res) => {
      res.writeHead(200);
      if (req.url === "/drip") {
        // Slow drip: one byte every 20ms for ~1s keeps the socket from ever going idle.
        let sent = 0;
        const interval = setInterval(() => {
          if (sent++ >= 50) {
            clearInterval(interval);
            res.end();
            return;
          }
          res.write("x");
        }, 20);
        res.on("close", () => clearInterval(interval));
        return;
      }
      res.end("y".repeat(64 * 1024));
    },
    async (baseUrl, agent) => {
      await assert.rejects(
        () => httpsPostForm(`${baseUrl}/big`, "a=1", agent, 5_000, 1024),
        /response exceeded 1024 bytes/
      );

      const startedAt = Date.now();
      await assert.rejects(
        () => httpsPostForm(`${baseUrl}/drip`, "a=1", agent, 200),
        /request timed out after 200ms/
      );
      assert.ok(Date.now() - startedAt < 900, "deadline must fire before the drip finishes");
    }
  );
});
