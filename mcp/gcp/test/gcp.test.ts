import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createGoogleTokenProvider,
  googleJsonRequest,
  inspectGcpAuth,
  MAX_RESPONSE_BYTES,
} from "../src/auth.js";
import {
  checkSqlSafety,
  createBigQueryClient,
} from "../src/bigquery.js";
import {
  assertBalancedLogFilter,
  createGcpClient,
  MAX_LIST_PAGES,
  redactText,
  redactValue,
} from "../src/gcp.js";

test("checkSqlSafety allows read-only SELECT/WITH and blocks mutations/comments", () => {
  assert.equal(checkSqlSafety("SELECT 1").safe, true);
  assert.equal(
    checkSqlSafety("-- delete from users\nWITH t AS (SELECT 'DROP TABLE x' AS s) SELECT * FROM t").safe,
    true
  );
  assert.equal(checkSqlSafety("# comment with TRUNCATE\nSELECT count(*) FROM ds.tbl").safe, true);

  const del = checkSqlSafety("SELECT 1; DELETE FROM ds.tbl WHERE true");
  assert.equal(del.safe, false);
  assert.equal(del.severity, "forbidden");
  assert.deepEqual(del.keywords, ["delete"]);

  const ddl = checkSqlSafety("/* note */ CREATE TABLE ds.t AS SELECT 1");
  assert.equal(ddl.safe, false);
  assert.equal(ddl.severity, "mutation");
  assert.deepEqual(ddl.keywords, ["create"]);

  assert.equal(checkSqlSafety("   -- only comment").safe, false);
});

test("checkSqlSafety refuses scripting, multi-statement, and lexer-confusion bypasses", () => {
  const bypasses = [
    "BEGIN DELETE FROM ds.t WHERE TRUE; END;",
    "IF TRUE THEN DROP TABLE ds.t; END IF;",
    "SELECT r'\\'; DELETE FROM ds.t WHERE TRUE; SELECT '1'",
    'SELECT R"\\"; DELETE FROM ds.t WHERE TRUE; SELECT "1"',
    "SELECT '''x'; DELETE FROM ds.t WHERE TRUE; SELECT 'y'''; DELETE FROM ds.t WHERE TRUE",
    "DECLARE x INT64; SELECT 1",
    "SET @@dataset_id = 'ds'",
    "FOR r IN (SELECT 1) DO DELETE FROM ds.t WHERE TRUE; END FOR;",
    "LOOP DELETE FROM ds.t WHERE TRUE; END LOOP;",
    "WHILE TRUE DO SELECT 1; END WHILE;",
    "REPEAT SELECT 1; UNTIL TRUE END REPEAT;",
    "ASSERT TRUE",
    "CALL ds.proc()",
    "EXECUTE IMMEDIATE 'DELETE FROM ds.t WHERE TRUE'",
    "EXPORT DATA OPTIONS(uri='gs://b/*') AS SELECT 1",
    "lbl: BEGIN SELECT 1; END",
    "SELECT 1; SELECT 2",
    "SELECT 'unterminated",
    "SELECT 1 /* unterminated",
  ];
  for (const sql of bypasses) {
    const res = checkSqlSafety(sql);
    assert.equal(res.safe, false, sql);
    assert.ok(res.reason, sql);
  }
});

test("checkSqlSafety allows ';' and DML words inside raw, bytes, and triple-quoted literals", () => {
  const allowed = [
    "SELECT r'\\d+; DELETE FROM x' AS re",
    `SELECT rb'a;b', br"DROP TABLE x;", b'c;d'`,
    "SELECT '''a ' b; DELETE FROM ds.t''' AS s",
    'SELECT """multi\nline; DROP TABLE ds.t""" AS s',
    "SELECT 'it\\'s; DELETE' AS s;",
    "SELECT `my;table`.col FROM `proj.ds.t;x`",
    "(SELECT 1) UNION ALL (SELECT 2)",
    "SELECT IF(a > 1, 'x', 'y'), REPLACE(s, 'a', 'b') FROM ds.t",
  ];
  for (const sql of allowed) {
    assert.deepEqual(checkSqlSafety(sql), { safe: true, severity: "safe", keywords: [] }, sql);
  }
});

test("ADC authorized_user and service_account auth resolve and cache tokens", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xtack-gcp-auth-"));
  try {
    const gcloudDir = path.join(tmp, ".config", "gcloud");
    fs.mkdirSync(gcloudDir, { recursive: true });
    fs.writeFileSync(
      path.join(gcloudDir, "application_default_credentials.json"),
      JSON.stringify({
        type: "authorized_user",
        client_id: "cid",
        client_secret: "csec",
        refresh_token: "rtok-secret",
        quota_project_id: "example-prod",
      })
    );

    const summary = inspectGcpAuth({}, tmp);
    assert.equal(summary.configured, true);
    assert.equal(summary.source, "authorized_user");
    assert.equal(summary.projectId, "example-prod");

    let tokenCalls = 0;
    const provider = createGoogleTokenProvider({
      env: {},
      homeDir: tmp,
      nowFn: () => 1_700_000_000_000,
      fetchFn: async (_url, init) => {
        tokenCalls += 1;
        assert.match(String(init?.body), /refresh_token=rtok-secret/);
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async text() {
            return JSON.stringify({ access_token: "ya29.test-token", expires_in: 3600 });
          },
        };
      },
    });

    const first = await provider.getAccessToken();
    const second = await provider.getAccessToken();
    assert.equal(first.accessToken, "ya29.test-token");
    assert.equal(second.accessToken, "ya29.test-token");
    assert.equal(tokenCalls, 1);

    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const saPath = path.join(tmp, "sa.json");
    fs.writeFileSync(
      saPath,
      JSON.stringify({
        type: "service_account",
        client_email: "bot@example-prod.iam.gserviceaccount.com",
        private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
        project_id: "example-prod",
      })
    );

    const saSummary = inspectGcpAuth({ GOOGLE_APPLICATION_CREDENTIALS: saPath }, tmp);
    assert.equal(saSummary.configured, true);
    assert.equal(saSummary.source, "service_account");
    assert.equal(saSummary.account, "bot@example-prod.iam.gserviceaccount.com");

    const saProvider = createGoogleTokenProvider({
      env: { GOOGLE_APPLICATION_CREDENTIALS: saPath },
      homeDir: tmp,
      nowFn: () => 1_700_000_000_000,
      fetchFn: async (_url, init) => {
        assert.match(String(init?.body), /jwt-bearer/);
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async text() {
            return JSON.stringify({ access_token: "ya29.sa-token", expires_in: 3600 });
          },
        };
      },
    });
    const saTok = await saProvider.getAccessToken();
    assert.equal(saTok.accessToken, "ya29.sa-token");
    assert.equal(saTok.defaultProjectId, "example-prod");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("BigQuery client dry-runs first, enforces 20 GiB cost gate, and sends maximumBytesBilled", async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  let scanBytes = "5368709120"; // 5 GiB
  let statementType = "SELECT";

  const bq = createBigQueryClient({
    tokenProvider: {
      async getAccessToken() {
        return { accessToken: "ya29.bq", defaultProjectId: "example-prod" };
      },
    },
    fetchFn: async (url, init) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      requests.push({ url, body });

      if ((body.configuration as { dryRun?: boolean } | undefined)?.dryRun) {
        assert.match(url, /\/jobs$/);
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async text() {
            return JSON.stringify({
              statistics: {
                totalBytesProcessed: scanBytes,
                query: {
                  totalBytesProcessed: scanBytes,
                  statementType,
                  cacheHit: false,
                  schema: { fields: [{ name: "cnt", type: "INT64" }] },
                },
              },
            });
          },
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async text() {
          return JSON.stringify({
            jobComplete: true,
            jobReference: { jobId: "job-1", location: "US" },
            schema: { fields: [{ name: "cnt", type: "INT64" }] },
            rows: [{ f: [{ v: "42" }] }],
            totalRows: "1",
            totalBytesProcessed: scanBytes,
          });
        },
      };
    },
  });

  await assert.rejects(
    () => bq.query({ sql: "DROP TABLE ds.t" }),
    /Read-only BigQuery policy refused mutation/i
  );
  assert.equal(requests.length, 0);

  const okRes = await bq.query({ sql: "SELECT count(*) AS cnt FROM ds.t" });
  assert.equal(okRes.executed, true);
  assert.equal(okRes.rows?.[0].cnt, "42");
  assert.deepEqual(requests[0].body.configuration, {
    dryRun: true,
    query: { query: "SELECT count(*) AS cnt FROM ds.t", useLegacySql: false },
  });
  // Estimate plus 10% headroom, below the 20 GiB gate.
  assert.equal(requests[1].body.maximumBytesBilled, String(Math.ceil(5368709120 * 1.1)));
  assert.equal(requests[1].body.timeoutMs, 30_000);

  // Tiny estimates still get a 1 GiB floor, but never above a user-provided cap.
  scanBytes = "0";
  requests.length = 0;
  await bq.query({ sql: "SELECT 1" });
  assert.equal(requests[1].body.maximumBytesBilled, String(1024 ** 3));
  requests.length = 0;
  await bq.query({ sql: "SELECT 1", maxBytesBilled: 50 * 1024 ** 2 });
  assert.equal(requests[1].body.maximumBytesBilled, String(50 * 1024 ** 2));

  // Server-side authoritative statementType check refuses anything that is not SELECT.
  for (const type of ["SCRIPT", "DELETE", "CREATE_TABLE_AS_SELECT", "EXPORT_DATA"]) {
    statementType = type;
    requests.length = 0;
    await assert.rejects(
      () => bq.query({ sql: "SELECT 1" }),
      new RegExp(`refused statement type "${type}"`)
    );
    assert.equal(requests.length, 1, "only the dry run may be sent");
    await assert.rejects(() => bq.dryRun({ sql: "SELECT 1" }), /refused statement type/);
  }
  statementType = "SELECT";
  scanBytes = "5368709120";

  // Raising max_bytes_billed above the gate requires confirm_large_scan.
  requests.length = 0;
  const raised = await bq.query({ sql: "SELECT 1", maxBytesBilled: 25 * 1024 ** 3 });
  assert.equal(raised.executed, false);
  assert.equal(raised.requiresConfirmation, true);
  assert.equal(requests.length, 1);
  const raisedOk = await bq.query({
    sql: "SELECT 1",
    maxBytesBilled: 25 * 1024 ** 3,
    confirmLargeScan: true,
  });
  assert.equal(raisedOk.executed, true);

  // Above 20 GiB pauses without executing until confirm_large_scan=true.
  scanBytes = String(25 * 1024 ** 3);
  requests.length = 0;
  const gated = await bq.query({ sql: "SELECT * FROM ds.huge LIMIT 10" });
  assert.equal(gated.executed, false);
  assert.equal(gated.requiresConfirmation, true);
  assert.equal(requests.length, 1);

  const confirmed = await bq.query({
    sql: "SELECT * FROM ds.huge LIMIT 10",
    confirmLargeScan: true,
  });
  assert.equal(confirmed.executed, true);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].body.maximumBytesBilled, String(Math.ceil(25 * 1024 ** 3 * 1.1)));

  // A confirmed scan above an explicit cap is still refused (cap is never exceeded).
  requests.length = 0;
  const overCap = await bq.query({
    sql: "SELECT * FROM ds.huge LIMIT 10",
    maxBytesBilled: 22 * 1024 ** 3,
    confirmLargeScan: true,
  });
  assert.equal(overCap.executed, false);
  assert.equal(requests.length, 1);
});

test("GCP client redacts PII/secrets in logs and formats metrics/PromQL", async () => {
  assert.equal(
    redactText("Bearer abc.def email user@example.com token ya29.secret123"),
    "Bearer <redacted> email <redacted> token <redacted>"
  );
  assert.deepEqual(
    redactValue({ api_key: "secret", nested: { note: "ghp_1234567890123456789012" } }),
    { api_key: "<redacted>", nested: { note: "<redacted>" } }
  );
  assert.equal(
    redactText("GET /cb?access_token=abc123&x=1&key=k9 and ?password=hunter2 &secret=s3 &token=t1"),
    "GET /cb?access_token=<redacted>&x=1&key=<redacted> and ?password=<redacted> &secret=<redacted> &token=<redacted>"
  );
  assert.equal(redactText(`k=AIza${"A".repeat(35)} done`), "k=<redacted> done");
  assert.equal(redactText("aws AKIAABCDEFGHIJKLMNOP end"), "aws <redacted> end");

  assert.equal(assertBalancedLogFilter('resource.type="k8s" AND (a OR b)'), 'resource.type="k8s" AND (a OR b)');
  assert.equal(assertBalancedLogFilter('textPayload:"a ) b"'), 'textPayload:"a ) b"');
  assert.throws(() => assertBalancedLogFilter("a) OR (b"), /unbalanced/);
  assert.throws(() => assertBalancedLogFilter("(a"), /unbalanced/);
  assert.throws(() => assertBalancedLogFilter('a:"open'), /unbalanced/);

  const gcp = createGcpClient({
    tokenProvider: {
      async getAccessToken() {
        return { accessToken: "ya29.gcp" };
      },
    },
    nowFn: () => Date.parse("2026-12-04T12:00:00Z"),
    fetchFn: async (url) => {
      if (url.includes("entries:list")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async text() {
            return JSON.stringify({
              entries: [
                {
                  insertId: "id1",
                  timestamp: "2026-12-04T11:55:00Z",
                  severity: "ERROR",
                  logName: "projects/example-prod/logs/app",
                  resource: { type: "k8s_container", labels: { pod_name: "api-1" } },
                  jsonPayload: {
                    message: "auth failed for alice@example.com",
                    authorization: "Bearer secret_jwt",
                  },
                },
              ],
            });
          },
        };
      }
      if (url.includes("prometheus/api/v1/query_range")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async text() {
            return JSON.stringify({
              status: "success",
              data: {
                resultType: "matrix",
                result: [
                  {
                    metric: { pod: "api-1", url: "https://x/?token=abc" },
                    values: [[1700000000, "0.25"]],
                  },
                ],
              },
            });
          },
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async text() {
          return JSON.stringify({ projects: [{ projectId: "example-prod", name: "Prod" }] });
        },
      };
    },
  });

  const logs = await gcp.fetchLogs({ projectId: "example-prod", severity: "ERROR" });
  assert.equal(logs.count, 1);
  assert.doesNotMatch(logs.entries[0].message, /alice@example\.com|secret_jwt/);
  assert.match(logs.entries[0].message, /<redacted>/);

  const prom = await gcp.queryPromql({ projectId: "example-prod", query: "up" });
  assert.equal(prom.resultCount, 1);
  assert.equal(prom.result[0].samples[0].value, "0.25");
  assert.deepEqual(prom.result[0].metric, { pod: "api-1", url: "https://x/?token=<redacted>" });

  await assert.rejects(
    () => gcp.fetchLogs({ projectId: "example-prod", severity: "ERROR OR true" }),
    /Invalid severity/
  );
  await assert.rejects(
    () => gcp.fetchLogs({ projectId: "example-prod", filter: "true) OR (true" }),
    /unbalanced/
  );
  await assert.rejects(
    () => gcp.fetchLogs({ projectId: "example-prod", filter: "a".repeat(2001) }),
    /exceeds 2000 characters/
  );
  await assert.rejects(
    () =>
      gcp.fetchLogs({
        projectId: "example-prod",
        startTime: "2026-11-20T00:00:00Z",
        endTime: "2026-12-04T12:00:00Z",
      }),
    /7-day limit/
  );
  await assert.rejects(
    () =>
      gcp.fetchMetrics({
        projectId: "example-prod",
        filter: 'metric.type="compute.googleapis.com/instance/cpu/utilization"',
        startTime: "2026-11-20T00:00:00Z",
        endTime: "2026-12-04T12:00:00Z",
      }),
    /7-day limit/
  );

  // High-cardinality metrics/PromQL payloads are sorted largest average first and capped to 20 KiB.
  const manyClient = createGcpClient({
    tokenProvider: {
      async getAccessToken() {
        return { accessToken: "ya29.gcp" };
      },
    },
    nowFn: () => Date.parse("2026-12-04T12:00:00Z"),
    fetchFn: async (url) => {
      if (url.includes("/timeSeries")) {
        const timeSeries = Array.from({ length: 20 }, (_, i) => ({
          metric: { type: "custom.googleapis.com/big", labels: { idx: String(i), pad: "x".repeat(1200) } },
          resource: { type: "k8s_container", labels: { pod: `pod-${i}` } },
          unit: "1",
          points: [{ interval: { endTime: "2026-12-04T12:00:00Z" }, value: { doubleValue: i + 1 } }],
        }));
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async text() {
            return JSON.stringify({ timeSeries });
          },
        };
      }
      const result = Array.from({ length: 20 }, (_, i) => ({
        metric: { pod: `pod-${i}`, pad: "y".repeat(1200) },
        values: [[1700000000, String(i + 1)]],
      }));
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async text() {
          return JSON.stringify({ status: "success", data: { resultType: "matrix", result } });
        },
      };
    },
  });

  const cappedMetrics = await manyClient.fetchMetrics({
    projectId: "example-prod",
    filter: 'metric.type="custom.googleapis.com/big"',
  });
  assert.equal(cappedMetrics.totalSeries, 20);
  assert.ok(cappedMetrics.omittedSeries > 0);
  assert.equal(cappedMetrics.series[0].summary?.avg, 20);
  assert.ok(Buffer.byteLength(JSON.stringify(cappedMetrics.series), "utf8") <= 22 * 1024);

  const cappedProm = await manyClient.queryPromql({
    projectId: "example-prod",
    query: "up",
  });
  assert.equal(cappedProm.totalSeries, 20);
  assert.ok(cappedProm.omittedSeries > 0);
  assert.equal((cappedProm.result[0].metric as Record<string, string>).pod, "pod-19");

  const projects = await gcp.listProjects();
  assert.equal(projects.projects[0].projectId, "example-prod");
});

test("redactText masks plain-text secret key/value pairs but leaves prose alone", () => {
  assert.equal(
    redactText('db password=hunter2 api_key: abc123 client_secret="xyz" ok'),
    'db password=<redacted> api_key: <redacted> client_secret="<redacted>" ok'
  );
  assert.equal(
    redactText(`{"accessKey": "AK1", "pwd":'p w', "token" : "a\\"b"} DB_PASSWORD=s3cr3t;`),
    `{"accessKey": "<redacted>", "pwd":'<redacted>', "token" : "<redacted>"} DB_PASSWORD=<redacted>;`
  );
  assert.equal(
    redactText("password reset email sent; token expired for secret santa"),
    "password reset email sent; token expired for secret santa"
  );
});

test("googleJsonRequest rejects response bodies larger than MAX_RESPONSE_BYTES", async () => {
  const tokenProvider = {
    async getAccessToken() {
      return { accessToken: "ya29.test" };
    },
  };
  const oversized = JSON.stringify({ pad: "x".repeat(MAX_RESPONSE_BYTES) });

  // Streaming body (real fetch Response) is aborted mid-read.
  await assert.rejects(
    () =>
      googleJsonRequest(
        async () => new Response(oversized, { status: 200 }),
        tokenProvider,
        "https://logging.googleapis.com/v2/entries:list"
      ),
    new RegExp(`response exceeded ${MAX_RESPONSE_BYTES} bytes`)
  );

  // Fakes without a stream are still refused.
  await assert.rejects(
    () =>
      googleJsonRequest(
        async () => ({ ok: true, status: 200, statusText: "OK", text: async () => oversized }),
        tokenProvider,
        "https://logging.googleapis.com/v2/entries:list"
      ),
    new RegExp(`response exceeded ${MAX_RESPONSE_BYTES} bytes`)
  );

  const ok = await googleJsonRequest<{ a: number }>(
    async () => new Response(JSON.stringify({ a: 1 }), { status: 200 }),
    tokenProvider,
    "https://logging.googleapis.com/v2/entries:list"
  );
  assert.deepEqual(ok, { a: 1 });
});

test("BigQuery dry run fails closed when totalBytesProcessed is missing or non-numeric", async () => {
  let statistics: Record<string, unknown> = {};
  const requests: string[] = [];
  const bq = createBigQueryClient({
    tokenProvider: {
      async getAccessToken() {
        return { accessToken: "ya29.bq", defaultProjectId: "example-prod" };
      },
    },
    fetchFn: async (url) => {
      requests.push(url);
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async text() {
          return JSON.stringify({ statistics });
        },
      };
    },
  });

  for (const stats of [
    { query: { statementType: "SELECT" } },
    { query: { statementType: "SELECT", totalBytesProcessed: "" } },
    { query: { statementType: "SELECT", totalBytesProcessed: "n/a" } },
    { totalBytesProcessed: "-5", query: { statementType: "SELECT" } },
  ]) {
    statistics = stats;
    requests.length = 0;
    await assert.rejects(
      () => bq.query({ sql: "SELECT * FROM ds.huge" }),
      /did not report a numeric totalBytesProcessed/
    );
    assert.equal(requests.length, 1, "only the dry run may be sent");
  }

  statistics = { totalBytesProcessed: "2048", query: { statementType: "SELECT" } };
  const dry = await bq.dryRun({ sql: "SELECT 1" });
  assert.equal(dry.totalBytesProcessed, 2048);
});

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    async text() {
      return JSON.stringify(body);
    },
  };
}

const staticTokenProvider = {
  async getAccessToken() {
    return { accessToken: "ya29.gcp" };
  },
};

test("Pub/Sub listing pages through topics and subscriptions and keeps only config fields", async () => {
  const requested: string[] = [];
  const gcp = createGcpClient({
    tokenProvider: staticTokenProvider,
    fetchFn: async (url) => {
      requested.push(url);
      const u = new URL(url);
      if (u.pathname.endsWith("/topics")) {
        return jsonResponse(
          u.searchParams.get("pageToken") === "t2"
            ? { topics: [{ name: "projects/example-prod/topics/orders" }] }
            : {
                topics: [
                  {
                    name: "projects/example-prod/topics/payments",
                    messageStoragePolicy: { allowedPersistenceRegions: ["asia-southeast2"] },
                    kmsKeyName: "projects/example-prod/locations/global/keyRings/r/cryptoKeys/k",
                    messageRetentionDuration: "86400s",
                    schemaSettings: { schema: "projects/example-prod/schemas/payment" },
                  },
                ],
                nextPageToken: "t2",
              }
        );
      }
      return jsonResponse({
        subscriptions: [
          {
            name: "projects/example-prod/subscriptions/payments-worker",
            topic: "projects/example-prod/topics/payments",
            ackDeadlineSeconds: 60,
            messageRetentionDuration: "604800s",
            enableMessageOrdering: true,
            enableExactlyOnceDelivery: false,
            expirationPolicy: {},
            deadLetterPolicy: {
              deadLetterTopic: "projects/example-prod/topics/payments-dlq",
              maxDeliveryAttempts: 5,
            },
            filter: 'attributes.kind = "refund"',
            state: "ACTIVE",
          },
          {
            name: "projects/example-prod/subscriptions/audit-push",
            topic: "projects/shared-prod/topics/audit",
            ackDeadlineSeconds: 10,
            pushConfig: {
              pushEndpoint: "https://hooks.example.com/in?token=abc",
              oidcToken: { serviceAccountEmail: "pusher@example-prod.iam.gserviceaccount.com" },
            },
            labels: { owner: "someone" },
          },
          {
            name: "projects/example-prod/subscriptions/orphan",
            topic: "_deleted-topic_",
            expirationPolicy: { ttl: "2678400s" },
            detached: true,
          },
        ],
      });
    },
  });

  const topics = await gcp.listPubsubTopics("example-prod");
  assert.deepEqual(topics, {
    projectId: "example-prod",
    truncated: false,
    topics: [
      {
        name: "payments",
        storageRegions: ["asia-southeast2"],
        messageRetentionSeconds: 86400,
        kmsEncrypted: true,
        hasSchema: true,
      },
      { name: "orders", storageRegions: [], messageRetentionSeconds: null, kmsEncrypted: false, hasSchema: false },
    ],
  });
  assert.equal(requested.length, 2);
  assert.match(requested[0], /^https:\/\/pubsub\.googleapis\.com\/v1\/projects\/example-prod\/topics\?pageSize=1000$/);
  assert.match(requested[1], /pageToken=t2/);

  const subs = await gcp.listPubsubSubscriptions("example-prod");
  assert.equal(subs.truncated, false);
  assert.deepEqual(subs.subscriptions[0], {
    name: "payments-worker",
    topic: "projects/example-prod/topics/payments",
    topicProject: "example-prod",
    topicName: "payments",
    delivery: "pull",
    ackDeadlineSeconds: 60,
    messageRetentionSeconds: 604800,
    retainAckedMessages: false,
    messageOrdering: true,
    exactlyOnce: false,
    expirationTtlSeconds: null,
    deadLetterTopic: "projects/example-prod/topics/payments-dlq",
    maxDeliveryAttempts: 5,
    hasFilter: true,
    state: "ACTIVE",
    detached: false,
  });
  assert.equal(subs.subscriptions[1].delivery, "push");
  assert.equal(subs.subscriptions[1].topicProject, "shared-prod");
  assert.equal(subs.subscriptions[2].topicProject, null);
  assert.equal(subs.subscriptions[2].topicName, null);
  assert.equal(subs.subscriptions[2].expirationTtlSeconds, 2678400);
  assert.equal(subs.subscriptions[2].detached, true);
  assert.doesNotMatch(JSON.stringify(subs), /hooks\.example\.com|token=abc|iam\.gserviceaccount|someone|refund/);

  await assert.rejects(() => gcp.listPubsubTopics("Bad Project!"), /project/i);
});

test("fetchLatestMetricValues pages through every series, keeps the newest point per label, and caps pages", async () => {
  const requested: URL[] = [];
  const gcp = createGcpClient({
    tokenProvider: staticTokenProvider,
    nowFn: () => Date.parse("2026-12-04T12:00:00Z"),
    fetchFn: async (url) => {
      const u = new URL(url);
      requested.push(u);
      const series = (sub: string, newest: unknown) => ({
        metric: { type: "pubsub.googleapis.com/subscription/num_undelivered_messages" },
        resource: { type: "pubsub_subscription", labels: { subscription_id: sub } },
        points: [
          { interval: { endTime: "2026-12-04T12:00:00Z" }, value: newest },
          { interval: { endTime: "2026-12-04T11:55:00Z" }, value: { int64Value: "999999" } },
        ],
      });
      if (!u.searchParams.get("pageToken")) {
        return jsonResponse({
          timeSeries: [series("orders-worker", { int64Value: "1500" }), series("idle", { int64Value: "0" })],
          nextPageToken: "p2",
        });
      }
      return jsonResponse({ timeSeries: [series("audit", { doubleValue: 7.4 }), series("", { int64Value: "3" })] });
    },
  });

  const res = await gcp.fetchLatestMetricValues({
    projectId: "example-prod",
    metricType: "pubsub.googleapis.com/subscription/num_undelivered_messages",
    groupByLabel: "resource.label.subscription_id",
  });
  assert.deepEqual(res, {
    projectId: "example-prod",
    metricType: "pubsub.googleapis.com/subscription/num_undelivered_messages",
    values: { "orders-worker": 1500, idle: 0, audit: 7.4 },
    seriesCount: 4,
    truncated: false,
  });
  assert.equal(requested.length, 2);
  const first = requested[0];
  assert.equal(first.pathname, "/v3/projects/example-prod/timeSeries");
  assert.equal(
    first.searchParams.get("filter"),
    'metric.type = "pubsub.googleapis.com/subscription/num_undelivered_messages"'
  );
  assert.equal(first.searchParams.get("interval.startTime"), "2026-12-04T11:45:00.000Z");
  assert.equal(first.searchParams.get("aggregation.alignmentPeriod"), "300s");
  assert.equal(first.searchParams.get("aggregation.perSeriesAligner"), "ALIGN_MAX");
  assert.equal(first.searchParams.get("aggregation.crossSeriesReducer"), "REDUCE_MAX");
  assert.equal(first.searchParams.get("aggregation.groupByFields"), "resource.label.subscription_id");
  assert.equal(requested[1].searchParams.get("pageToken"), "p2");

  await assert.rejects(
    () => gcp.fetchLatestMetricValues({ projectId: "example-prod", metricType: 'x" OR true', groupByLabel: "resource.label.a" }),
    /metric type/i
  );
  await assert.rejects(
    () => gcp.fetchLatestMetricValues({ projectId: "example-prod", metricType: "a.googleapis.com/b", groupByLabel: "labels" }),
    /label/i
  );

  let calls = 0;
  const endless = createGcpClient({
    tokenProvider: staticTokenProvider,
    fetchFn: async () => {
      calls += 1;
      return jsonResponse({ timeSeries: [], subscriptions: [], nextPageToken: `p${calls}` });
    },
  });
  const capped = await endless.fetchLatestMetricValues({
    projectId: "example-prod",
    metricType: "a.googleapis.com/b",
    groupByLabel: "resource.label.subscription_id",
  });
  assert.equal(capped.truncated, true);
  assert.equal(calls, MAX_LIST_PAGES);
  calls = 0;
  assert.equal((await endless.listPubsubSubscriptions("example-prod")).truncated, true);
  assert.equal(calls, MAX_LIST_PAGES);
});
