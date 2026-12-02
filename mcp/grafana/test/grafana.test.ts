import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createGrafanaClient,
  createMtlsAgentProvider,
  GrafanaRequestFn,
  resolveGrafanaConfig,
} from "../src/grafana.js";

test("resolveGrafanaConfig validates URL, mTLS pair, and token requirements", () => {
  assert.deepEqual(
    resolveGrafanaConfig({
      GRAFANA_URL: "https://grafana.internal/",
      GRAFANA_CERT_PATH: "/tmp/client.pem",
      GRAFANA_KEY_PATH: "/tmp/client.key",
      GRAFANA_ORG: "org-b",
    }),
    {
      baseUrl: "https://grafana.internal",
      certPath: "/tmp/client.pem",
      keyPath: "/tmp/client.key",
      caPath: undefined,
      token: undefined,
      defaultOrg: "org-b",
    }
  );

  assert.deepEqual(
    resolveGrafanaConfig({
      GRAFANA_URL: "https://grafana.internal",
      GRAFANA_TOKEN: "glsa-token",
    }),
    {
      baseUrl: "https://grafana.internal",
      certPath: undefined,
      keyPath: undefined,
      caPath: undefined,
      token: "glsa-token",
      defaultOrg: undefined,
    }
  );

  assert.throws(() => resolveGrafanaConfig({}), /Missing GRAFANA_URL/);
  assert.throws(
    () =>
      resolveGrafanaConfig({
        GRAFANA_URL: "https://grafana.internal",
        GRAFANA_CERT_PATH: "/tmp/client.pem",
      }),
    /Both GRAFANA_CERT_PATH and GRAFANA_KEY_PATH/
  );
  assert.throws(
    () => resolveGrafanaConfig({ GRAFANA_URL: "https://grafana.internal" }),
    /Missing Grafana authentication/
  );
});

test("createMtlsAgentProvider reloads agent on mtime change and rejects expired certs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xtack-mtls-"));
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
      "/CN=xtack-test-1",
    ]);

    let nowMs = Date.now();
    const provider = createMtlsAgentProvider(
      certPath,
      keyPath,
      undefined,
      () => nowMs
    );

    const agent1 = provider.getAgent();
    const agent1Again = provider.getAgent();
    assert.equal(agent1, agent1Again);

    // Simulate pkictl rotating the cert on disk with a bumped mtime.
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
      "/CN=xtack-test-2",
    ]);
    fs.utimesSync(certPath, nextTime, nextTime);
    fs.utimesSync(keyPath, nextTime, nextTime);

    const agent2 = provider.getAgent();
    assert.notEqual(agent2, agent1);

    // Advance clock past 1-day validity to verify clear expiry message.
    nowMs = Date.now() + 3 * 24 * 60 * 60 * 1000;
    assert.throws(
      () => provider.getAgent(),
      /Grafana client certificate expired.*no MCP restart needed/
    );

    provider.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("listDatasources filters synthetic entries and queryPrometheus prefers Thanos", async () => {
  const requestedUrls: string[] = [];
  const fakeRequest: GrafanaRequestFn = async (url) => {
    requestedUrls.push(url);
    if (url.endsWith("/api/frontend/settings")) {
      return {
        status: 200,
        body: JSON.stringify({
          datasources: {
            "-- Mixed --": { name: "-- Mixed --", type: "datasource" },
            "Loki Metrics": { id: 19, name: "Loki Metrics", type: "prometheus" },
            Thanos: { id: 8, name: "Thanos", type: "prometheus" },
            Loki: { id: 11, name: "Loki", type: "loki" },
          },
        }),
      };
    }
    return {
      status: 200,
      body: JSON.stringify({ status: "success", data: { result: [] } }),
    };
  };

  const client = createGrafanaClient(
    { baseUrl: "https://grafana.internal", token: "secret-tok" },
    fakeRequest
  );

  const datasources = await client.listDatasources();
  assert.deepEqual(datasources, [
    { id: 19, name: "Loki Metrics", type: "prometheus" },
    { id: 8, name: "Thanos", type: "prometheus" },
    { id: 11, name: "Loki", type: "loki" },
  ]);

  await client.queryPrometheus({ query: "up" });
  assert.equal(
    requestedUrls[2],
    "https://grafana.internal/api/datasources/proxy/8/api/v1/query?query=up"
  );

  await client.queryPrometheus({
    query: "up",
    start: "2026-12-02T00:00:00Z",
    end: "2026-12-02T01:00:00Z",
    step: "30s",
  });
  assert.match(
    requestedUrls[4],
    /^https:\/\/grafana\.internal\/api\/datasources\/proxy\/8\/api\/v1\/query_range\?/
  );
  assert.match(requestedUrls[4], /step=30s/);
});

test("queryLoki converts ISO timestamps to nanoseconds and targets Loki datasource", async () => {
  const requestedUrls: string[] = [];
  const fakeRequest: GrafanaRequestFn = async (url) => {
    requestedUrls.push(url);
    if (url.endsWith("/api/frontend/settings")) {
      return {
        status: 200,
        body: JSON.stringify({
          datasources: {
            Loki: { id: 11, name: "Loki", type: "loki" },
          },
        }),
      };
    }
    return { status: 200, body: JSON.stringify({ status: "success", data: {} }) };
  };

  const client = createGrafanaClient(
    { baseUrl: "https://grafana.internal", token: "tok" },
    fakeRequest
  );

  await client.queryLoki({
    query: '{service="api"}',
    start: "2026-12-02T00:00:00.000Z",
    end: "2026-12-02T01:00:00.000Z",
    limit: 25,
  });

  const callUrl = new URL(requestedUrls[1]);
  assert.equal(callUrl.pathname, "/api/datasources/proxy/11/loki/api/v1/query_range");
  assert.equal(
    callUrl.searchParams.get("start"),
    (BigInt(Date.parse("2026-12-02T00:00:00.000Z")) * 1_000_000n).toString()
  );
  assert.equal(
    callUrl.searchParams.get("end"),
    (BigInt(Date.parse("2026-12-02T01:00:00.000Z")) * 1_000_000n).toString()
  );
  assert.equal(callUrl.searchParams.get("limit"), "25");
  assert.equal(callUrl.searchParams.get("direction"), "backward");
});

test("getDashboard compacts nested row panels and preserves target queries", async () => {
  const fakeRequest: GrafanaRequestFn = async () => ({
    status: 200,
    body: JSON.stringify({
      meta: { folderTitle: "Prod" },
      dashboard: {
        uid: "dash-1",
        title: "Service Health",
        tags: ["prod"],
        panels: [
          {
            type: "row",
            panels: [
              {
                id: 2,
                title: "Error Rate",
                type: "graph",
                datasource: "Thanos",
                targets: [{ refId: "A", expr: "rate(errors_total[5m])" }],
              },
            ],
          },
        ],
      },
    }),
  });

  const client = createGrafanaClient(
    { baseUrl: "https://grafana.internal", token: "tok" },
    fakeRequest
  );

  const dashboard = await client.getDashboard("dash-1", false);
  assert.deepEqual(dashboard, {
    uid: "dash-1",
    title: "Service Health",
    tags: ["prod"],
    folderTitle: "Prod",
    panels: [
      {
        id: 2,
        title: "Error Rate",
        type: "graph",
        datasource: "Thanos",
        targets: [
          {
            refId: "A",
            expr: "rate(errors_total[5m])",
            query: undefined,
            rawSql: undefined,
          },
        ],
      },
    ],
  });
});

test("multi-org resolution sends X-Grafana-Org-Id for org name and numeric ID", async () => {
  const calls: Array<{ url: string; orgHeader?: string }> = [];
  const fakeRequest: GrafanaRequestFn = async (url, options) => {
    calls.push({ url, orgHeader: options.headers["X-Grafana-Org-Id"] });
    if (url.endsWith("/api/user/orgs")) {
      return {
        status: 200,
        body: JSON.stringify([
          { orgId: 26, name: "org-a", role: "Editor" },
          { orgId: 1032, name: "org-b", role: "Editor" },
        ]),
      };
    }
    if (url.endsWith("/api/frontend/settings")) {
      return {
        status: 200,
        body: JSON.stringify({
          datasources: {
            Thanos: { id: 1108, name: "Thanos", type: "prometheus" },
          },
        }),
      };
    }
    if (url.includes("/api/search")) {
      return { status: 200, body: JSON.stringify([]) };
    }
    return {
      status: 200,
      body: JSON.stringify({ status: "success", data: { result: [] } }),
    };
  };

  const client = createGrafanaClient(
    { baseUrl: "https://grafana.internal", token: "tok" },
    fakeRequest
  );

  const orgs = await client.listOrgs();
  assert.deepEqual(orgs, [
    { orgId: 26, name: "org-a", role: "Editor" },
    { orgId: 1032, name: "org-b", role: "Editor" },
  ]);

  // Org name resolves via cached listOrgs() and sends X-Grafana-Org-Id: 1032 to both settings and proxy.
  await client.queryPrometheus({ query: "up", org: "ORG-B" });
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url, "https://grafana.internal/api/frontend/settings");
  assert.equal(calls[1].orgHeader, "1032");
  assert.equal(
    calls[2].url,
    "https://grafana.internal/api/datasources/proxy/1108/api/v1/query?query=up"
  );
  assert.equal(calls[2].orgHeader, "1032");

  // Numeric org ID sends header directly without extra /api/user/orgs call.
  await client.searchDashboards({ org: 26, limit: 5 });
  assert.equal(calls[3].orgHeader, "26");

  // Unknown org throws with available list.
  await assert.rejects(
    () => client.listDatasources("unknown-org"),
    /Grafana organization "unknown-org" not found\. Available: org-a \(26\), org-b \(1032\)/
  );
});
