import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { googleJsonRequest, HttpFetchFn } from "../src/auth.js";
import {
  dryRunShape,
  fetchLogsShape,
  fetchMetricsShape,
  listDatasetsShape,
  queryPromqlShape,
  queryShape,
} from "../src/schemas.js";

const logs = z.object(fetchLogsShape);
const metrics = z.object(fetchMetricsShape);
const query = z.object(queryShape);

test("fetchLogsShape severity is normalized to upper case and validated", () => {
  assert.equal(logs.parse({ project_id: "p", severity: " error " }).severity, "ERROR");
  assert.equal(logs.parse({ project_id: "p", severity: "Warning" }).severity, "WARNING");
  assert.equal(logs.parse({ project_id: "p" }).severity, undefined);
  for (const bad of ["FATAL", "", 3]) {
    assert.equal(logs.safeParse({ project_id: "p", severity: bad }).success, false, String(bad));
  }
  assert.equal(logs.safeParse({ project_id: "", severity: "INFO" }).success, false);
  assert.equal(logs.safeParse({ project_id: "p", range_minutes: 10081 }).success, false);
  assert.equal(logs.safeParse({ project_id: "p", filter: "a".repeat(2001) }).success, false);
  assert.equal(logs.safeParse({ project_id: "p", limit: 201 }).success, false);
});

test("fetchMetricsShape aligner/reducer must match ALIGN_*/REDUCE_*", () => {
  const base = { project_id: "p", filter: "metric.type = \"x\"" };
  assert.ok(metrics.safeParse({ ...base, aligner: "ALIGN_MEAN", reducer: "REDUCE_SUM" }).success);
  assert.ok(metrics.safeParse({ ...base, aligner: "ALIGN_PERCENTILE_99" }).success);
  for (const bad of [{ aligner: "align_mean" }, { aligner: "ALIGN_" }, { aligner: "MEAN" }, { reducer: "REDUCE_SUM; x" }, { reducer: "ALIGN_MEAN" }]) {
    assert.equal(metrics.safeParse({ ...base, ...bad }).success, false, JSON.stringify(bad));
  }
  assert.equal(metrics.safeParse({ project_id: "p", filter: "" }).success, false);
  assert.equal(z.object(queryPromqlShape).safeParse({ project_id: "p", query: "up", step_seconds: 9 }).success, false);
});

test("location regex accepts BigQuery regions and rejects injection-shaped values", () => {
  const dry = z.object(dryRunShape);
  for (const loc of ["US", "EU", "us-central1", "asia-southeast2"]) {
    assert.ok(dry.safeParse({ sql: "SELECT 1", location: loc }).success, loc);
  }
  for (const loc of ["", "1us", "us central1", "us/central1", "U", "a".repeat(42)]) {
    assert.equal(dry.safeParse({ sql: "SELECT 1", location: loc }).success, false, loc);
  }
});

test("queryShape: max_bytes_billed positive int, confirm_large_scan boolean, max_results capped", () => {
  assert.ok(query.safeParse({ sql: "SELECT 1", max_bytes_billed: 1024, confirm_large_scan: true }).success);
  for (const bad of [
    { max_bytes_billed: 0 },
    { max_bytes_billed: -1 },
    { max_bytes_billed: 1.5 },
    { max_bytes_billed: "1024" },
    { confirm_large_scan: "true" },
    { confirm_large_scan: 1 },
    { max_results: 0 },
    { max_results: 1_000_000 },
    { sql: "" },
  ]) {
    assert.equal(query.safeParse({ sql: "SELECT 1", ...bad }).success, false, JSON.stringify(bad));
  }
  assert.equal(z.object(listDatasetsShape).safeParse({ project_id: 5 }).success, false);
});

test("googleJsonRequest aborts the fetch when timeoutMs elapses", async () => {
  let seen: AbortSignal | undefined;
  const hangingFetch: HttpFetchFn = (_url, init) =>
    new Promise((_resolve, reject) => {
      seen = init?.signal ?? undefined;
      seen?.addEventListener("abort", () => reject(seen?.reason));
    });
  const started = Date.now();
  await assert.rejects(
    googleJsonRequest(hangingFetch, { getAccessToken: async () => ({ accessToken: "t" }) }, "https://example.invalid/x", { timeoutMs: 30 }),
    { name: "AbortError" }
  );
  assert.equal(seen?.aborted, true);
  assert.ok(Date.now() - started < 5000);
});

test("googleJsonRequest adds actionable hints on 403 and 429 responses", async () => {
  await assert.rejects(
    googleJsonRequest(
      async () => ({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        async text() {
          return JSON.stringify({ error: { message: "VPC Service Controls" } });
        },
      }),
      { getAccessToken: async () => ({ accessToken: "t" }) },
      "https://example.invalid/x"
    ),
    /VPN \/ VPC-SC/
  );

  await assert.rejects(
    googleJsonRequest(
      async () => ({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        async text() {
          return JSON.stringify({ error: { message: "Quota exceeded" } });
        },
      }),
      { getAccessToken: async () => ({ accessToken: "t" }) },
      "https://example.invalid/x"
    ),
    /do not retry immediately/
  );
});
