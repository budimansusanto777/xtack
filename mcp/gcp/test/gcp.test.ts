import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createGoogleTokenProvider,
  inspectGcpAuth,
} from "../src/auth.js";
import {
  checkSqlSafety,
  createBigQueryClient,
} from "../src/bigquery.js";
import {
  createGcpClient,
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

test("BigQuery client dry-runs first, enforces 100 GiB cost gate, and sends maximumBytesBilled", async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  let scanBytes = "5368709120"; // 5 GiB

  const bq = createBigQueryClient({
    tokenProvider: {
      async getAccessToken() {
        return { accessToken: "ya29.bq", defaultProjectId: "example-prod" };
      },
    },
    fetchFn: async (url, init) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      requests.push({ url, body });

      if (body.dryRun) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async text() {
            return JSON.stringify({
              totalBytesProcessed: scanBytes,
              cacheHit: false,
              schema: { fields: [{ name: "cnt", type: "INT64" }] },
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
  assert.equal(requests[0].body.dryRun, true);
  assert.equal(requests[1].body.maximumBytesBilled, String(100 * 1024 ** 3));

  // Above 100 GiB pauses without executing until confirm_large_scan=true.
  scanBytes = String(150 * 1024 ** 3);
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
                result: [{ metric: { pod: "api-1" }, values: [[1700000000, "0.25"]] }],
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

  const projects = await gcp.listProjects();
  assert.equal(projects.projects[0].projectId, "example-prod");
});
