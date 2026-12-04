import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createConduitClient,
  createMtlsAgentProvider,
  normalizeApiUrl,
  parsePhabId,
  resolveConduitConfig,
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

test("createTask checks for open title duplicates and creates task via maniphest.edit", async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let existingTasks: Array<Record<string, unknown>> = [];

  const fakeFetch: typeof fetch = async (input, init) => {
    const method = String(input).split("/api/")[1];
    const params = JSON.parse(
      new URLSearchParams(String(init?.body ?? "")).get("params") ?? "{}"
    ) as Record<string, unknown>;
    calls.push({ method, params });

    if (method === "maniphest.search") {
      return new Response(
        JSON.stringify({
          result: { data: existingTasks },
          error_code: null,
          error_info: null,
        })
      );
    }
    if (method === "maniphest.edit") {
      return new Response(
        JSON.stringify({
          result: { object: { id: 5012, phid: "PHID-TASK-5012" } },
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

  await assert.rejects(
    () => client.createTask({ title: "   ", description: "Body" }),
    /Task title cannot be empty/
  );
  await assert.rejects(
    () => client.createTask({ title: "Title", description: " " }),
    /Task description cannot be empty/
  );

  const created = await client.createTask({
    title: "Fix checkout nil tax",
    description: "## Summary\nGuard missing tax row.",
    priority: "high",
    projectPhids: ["PHID-PROJ-1", " "],
    ownerPhid: "PHID-USER-2",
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
  assert.deepEqual(
    calls.map((c) => c.method),
    ["maniphest.search", "maniphest.edit"]
  );
  assert.deepEqual(calls[1].params.transactions, [
    { type: "title", value: "Fix checkout nil tax" },
    { type: "description", value: "## Summary\nGuard missing tax row." },
    { type: "priority", value: "high" },
    { type: "owner", value: "PHID-USER-2" },
    { type: "projects.add", value: ["PHID-PROJ-1"] },
  ]);

  calls.length = 0;
  existingTasks = [
    {
      id: 5012,
      phid: "PHID-TASK-5012",
      fields: { name: "fix checkout nil tax" },
    },
  ];
  const dup = await client.createTask({
    title: "Fix checkout nil tax",
    description: "Retry after timeout",
  });
  assert.deepEqual(dup, {
    created: false,
    duplicateFound: true,
    id: 5012,
    taskId: "T5012",
    phid: "PHID-TASK-5012",
    title: "fix checkout nil tax",
    uri: "https://phab.internal/T5012",
  });
  assert.deepEqual(
    calls.map((c) => c.method),
    ["maniphest.search"]
  );

  calls.length = 0;
  const forced = await client.createTask({
    title: "Fix checkout nil tax",
    description: "Explicit second task",
    allowDuplicate: true,
  });
  assert.equal(forced.created, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "maniphest.edit");
});
