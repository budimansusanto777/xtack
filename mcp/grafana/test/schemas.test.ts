import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { z } from "zod";
import { defaultHttpsRequest } from "../src/grafana.js";
import {
  getDashboardShape,
  listAlertsShape,
  orgSchema,
  queryLokiShape,
  queryPrometheusShape,
  searchDashboardsShape,
} from "../src/schemas.js";

const prom = z.object(queryPrometheusShape);
const loki = z.object(queryLokiShape);

test("queryPrometheusShape step accepts durations and rejects malformed values", () => {
  for (const step of ["30s", "1m", "500ms", "60", "2h", "1d", "1w"]) {
    assert.ok(prom.safeParse({ query: "up", step }).success, step);
  }
  for (const step of ["1x", "-1s", "1 m", "", "s", "1.5s", "1mm"]) {
    assert.equal(prom.safeParse({ query: "up", step }).success, false, step);
  }
});

test("datasource_id must be a positive integer; time range fields are optional strings", () => {
  for (const schema of [prom, loki]) {
    assert.ok(schema.safeParse({ query: "q", datasource_id: 7 }).success);
    for (const id of [0, -1, 1.5, "7"]) {
      assert.equal(schema.safeParse({ query: "q", datasource_id: id }).success, false, String(id));
    }
    assert.ok(schema.safeParse({ query: "q", start: "2026-01-01T00:00:00Z", end: "1767225600" }).success);
    assert.equal(schema.safeParse({ query: "q", start: 1767225600 }).success, false);
    assert.equal(schema.safeParse({}).success, false);
  }
});

test("loki direction/limit and other list limits are bounded", () => {
  assert.ok(loki.safeParse({ query: "q", direction: "forward", limit: 500 }).success);
  assert.equal(loki.safeParse({ query: "q", direction: "up" }).success, false);
  assert.equal(loki.safeParse({ query: "q", limit: 501 }).success, false);
  assert.equal(z.object(searchDashboardsShape).safeParse({ limit: 51 }).success, false);
  assert.equal(z.object(listAlertsShape).safeParse({ limit: 0 }).success, false);
  assert.equal(z.object(getDashboardShape).parse({ uid: "u" }).include_raw, false);
});

test("orgSchema accepts a name or positive integer id", () => {
  for (const ok of ["org-b", 3, undefined]) {
    assert.ok(orgSchema.safeParse(ok).success, String(ok));
  }
  for (const bad of [0, -2, 1.5, true]) {
    assert.equal(orgSchema.safeParse(bad).success, false, String(bad));
  }
});

test("defaultHttpsRequest aborts when the server never responds", async (t) => {
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => sockets.push(s));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    sockets.forEach((s) => s.destroy());
    server.close();
  });
  const { port } = server.address() as net.AddressInfo;
  const started = Date.now();
  await assert.rejects(
    defaultHttpsRequest(`https://127.0.0.1:${port}/api/health`, { headers: {}, timeoutMs: 50 }),
    /timed out after 50ms/
  );
  assert.ok(Date.now() - started < 5000);
});
