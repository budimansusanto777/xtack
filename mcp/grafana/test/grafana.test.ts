import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildExploreUrl,
  createGrafanaClient,
  createMtlsAgentProvider,
  defaultHttpsRequest,
  GrafanaRequestFn,
  resolveGrafanaConfig,
  validateLokiQuery,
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
      body: JSON.stringify({
        status: "success",
        data: { result: [] },
        warnings: ["partial response: store eu-1 unavailable"],
      }),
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

  // listDatasources() filled the datasource cache, so queries go straight to the proxy.
  const instant = (await client.queryPrometheus({ query: "up" })) as { warnings?: string[] };
  // Thanos partial-response warnings must reach callers so they can flag incomplete data.
  assert.deepEqual(instant.warnings, ["partial response: store eu-1 unavailable"]);
  assert.equal(
    requestedUrls[1],
    "https://grafana.internal/api/datasources/proxy/8/api/v1/query?query=up"
  );

  await client.queryPrometheus({
    query: "up",
    start: "2026-12-02T00:00:00Z",
    end: "2026-12-02T01:00:00Z",
    step: "30s",
  });
  assert.match(
    requestedUrls[2],
    /^https:\/\/grafana\.internal\/api\/datasources\/proxy\/8\/api\/v1\/query_range\?/
  );
  assert.match(requestedUrls[2], /step=30s/);
  assert.equal(
    requestedUrls.filter((u) => u.endsWith("/api/frontend/settings")).length,
    1
  );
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

test("datasource lookups are cached per org, shared by concurrent queries, and expire after the TTL", async () => {
  let now = 1_000_000;
  let failNextSettings = false;
  const settingsCalls: Array<string | undefined> = [];
  const fakeRequest: GrafanaRequestFn = async (url, options) => {
    if (url.endsWith("/api/frontend/settings")) {
      settingsCalls.push(options.headers["X-Grafana-Org-Id"]);
      if (failNextSettings) {
        failNextSettings = false;
        return { status: 502, body: "bad gateway" };
      }
      return {
        status: 200,
        body: JSON.stringify({
          datasources: {
            Thanos: { id: 8, name: "Thanos", type: "prometheus" },
            Loki: { id: 11, name: "Loki", type: "loki" },
          },
        }),
      };
    }
    return { status: 200, body: JSON.stringify({ status: "success", data: { result: [] } }) };
  };
  const client = createGrafanaClient(
    { baseUrl: "https://grafana.internal", token: "tok" },
    fakeRequest,
    { datasourceCacheTtlMs: 60_000, nowFn: () => now }
  );

  // Concurrent queries for one org share a single settings lookup.
  await Promise.all([
    client.queryPrometheus({ query: "up" }),
    client.queryPrometheus({ query: "up" }),
    client.queryPrometheus({ query: "up" }),
    client.queryLoki({ query: '{service="api"}' }),
  ]);
  assert.deepEqual(settingsCalls, [undefined]);

  // Another org has its own entry; the first org stays cached.
  await client.queryPrometheus({ query: "up", org: 26 });
  await client.queryPrometheus({ query: "up" });
  assert.deepEqual(settingsCalls, [undefined, "26"]);

  // Entries expire after the TTL.
  now += 60_001;
  await client.queryPrometheus({ query: "up" });
  assert.equal(settingsCalls.length, 3);

  // A failed lookup is not cached.
  now += 60_001;
  failNextSettings = true;
  await assert.rejects(() => client.queryPrometheus({ query: "up" }), /HTTP 502/);
  await client.queryPrometheus({ query: "up" });
  assert.equal(settingsCalls.length, 5);

  // The list tool always reads fresh data and refreshes the cache.
  await client.listDatasources();
  assert.equal(settingsCalls.length, 6);
  await client.queryPrometheus({ query: "up" });
  assert.equal(settingsCalls.length, 6);
});

test("buildExploreLink adds orgId, reuses cached datasources, and returns null without a matching type", async () => {
  const settingsCalls: string[] = [];
  const fakeRequest: GrafanaRequestFn = async (url, options) => {
    if (url.endsWith("/api/frontend/settings")) {
      settingsCalls.push(options.headers["X-Grafana-Org-Id"] ?? "default");
      return {
        status: 200,
        body: JSON.stringify({
          datasources: { Thanos: { id: 8, uid: "thanos-uid", name: "Thanos", type: "prometheus" } },
        }),
      };
    }
    return { status: 200, body: JSON.stringify({ status: "success", data: { result: [] } }) };
  };
  const client = createGrafanaClient({ baseUrl: "https://grafana.internal", token: "tok" }, fakeRequest);

  await client.queryPrometheus({ query: "up", org: 26 });
  const link = await client.buildExploreLink({
    datasourceType: "prometheus",
    query: 'up{namespace="a"}',
    rangeFrom: "now-6h",
    rangeTo: "now",
    org: 26,
  });
  assert.ok(link);
  assert.match(link, /^https:\/\/grafana\.internal\/explore\?left=/);
  assert.match(link, /&orgId=26$/);
  assert.ok(decodeURIComponent(link).includes('"uid":"thanos-uid"'));
  assert.equal(
    await client.buildExploreLink({ datasourceType: "loki", query: "{a=\"b\"}", rangeFrom: "1", rangeTo: "2", org: 26 }),
    null
  );
  assert.deepEqual(settingsCalls, ["26"]);
});

test("explicit datasource_id is checked against the expected datasource type", async () => {
  const requestedUrls: string[] = [];
  const fakeRequest: GrafanaRequestFn = async (url) => {
    requestedUrls.push(url);
    if (url.endsWith("/api/frontend/settings")) {
      return {
        status: 200,
        body: JSON.stringify({
          datasources: {
            Thanos: { id: 8, name: "Thanos", type: "prometheus" },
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

  await assert.rejects(
    () => client.queryLoki({ query: '{service="api"}', datasourceId: 8 }),
    /datasource 8 \("Thanos"\) has type "prometheus", expected "loki"/
  );
  await assert.rejects(
    () => client.queryPrometheus({ query: "up", datasourceId: 11 }),
    /has type "loki", expected "prometheus"/
  );
  await assert.rejects(
    () => client.queryPrometheus({ query: "up", datasourceId: 999 }),
    /datasource 999 not found/
  );
  assert.ok(requestedUrls.every((u) => !u.includes("/api/datasources/proxy/")));

  await client.queryLoki({ query: '{service="api"}', datasourceId: 11 });
  assert.match(requestedUrls.at(-1)!, /\/api\/datasources\/proxy\/11\/loki\//);
});

test("buildExploreUrl encodes a Prometheus query into Explore left-pane state", () => {
  const url = buildExploreUrl("https://grafana.internal/", {
    datasourceUid: "thanos-uid",
    datasourceType: "prometheus",
    query: 'rate(errors_total{service="api"}[5m])',
    rangeFrom: "now-1h",
    rangeTo: "now",
  });

  assert.equal(url.startsWith("https://grafana.internal/explore?left="), true);
  // The JSON payload must be URL-encoded (quotes, braces, spaces escaped).
  assert.ok(url.includes("%22") && !url.includes('"'));
  const encoded = url.slice("https://grafana.internal/explore?left=".length);
  const decoded = JSON.parse(decodeURIComponent(encoded));
  assert.deepEqual(decoded, {
    datasource: "thanos-uid",
    queries: [
      {
        refId: "A",
        datasource: { type: "prometheus", uid: "thanos-uid" },
        expr: 'rate(errors_total{service="api"}[5m])',
      },
    ],
    range: { from: "now-1h", to: "now" },
  });
});

test("buildExploreUrl tags Loki queries with queryType range and strips a trailing slash from baseUrl", () => {
  const url = buildExploreUrl("https://grafana.internal", {
    datasourceUid: "loki-uid",
    datasourceType: "loki",
    query: '{service="api"} |= "error"',
    rangeFrom: "1735689600000",
    rangeTo: "1735693200000",
  });

  const encoded = url.slice("https://grafana.internal/explore?left=".length);
  const decoded = JSON.parse(decodeURIComponent(encoded));
  assert.deepEqual(decoded, {
    datasource: "loki-uid",
    queries: [
      {
        refId: "A",
        datasource: { type: "loki", uid: "loki-uid" },
        expr: '{service="api"} |= "error"',
        queryType: "range",
      },
    ],
    range: { from: "1735689600000", to: "1735693200000" },
  });
});

test("queryPrometheus and queryLoki responses include an exploreUrl built from the resolved datasource", async () => {
  const fakeRequest: GrafanaRequestFn = async (url) => {
    if (url.endsWith("/api/frontend/settings")) {
      return {
        status: 200,
        body: JSON.stringify({
          datasources: {
            Thanos: { id: 8, uid: "thanos-uid", name: "Thanos", type: "prometheus" },
            Loki: { id: 11, uid: "loki-uid", name: "Loki", type: "loki" },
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

  const promResult = (await client.queryPrometheus({ query: "up" })) as Record<
    string,
    unknown
  >;
  assert.equal(
    promResult.exploreUrl,
    buildExploreUrl("https://grafana.internal", {
      datasourceUid: "thanos-uid",
      datasourceType: "prometheus",
      query: "up",
      rangeFrom: "now-1h",
      rangeTo: "now",
    })
  );

  const lokiResult = (await client.queryLoki({
    query: '{service="api"}',
    start: "2026-12-02T00:00:00.000Z",
    end: "2026-12-02T01:00:00.000Z",
  })) as Record<string, unknown>;
  assert.equal(
    lokiResult.exploreUrl,
    buildExploreUrl("https://grafana.internal", {
      datasourceUid: "loki-uid",
      datasourceType: "loki",
      query: '{service="api"}',
      rangeFrom: String(Date.parse("2026-12-02T00:00:00.000Z")),
      rangeTo: String(Date.parse("2026-12-02T01:00:00.000Z")),
    })
  );
});

test("org name cache refetches once on miss", async () => {
  let orgFetches = 0;
  let orgs = [{ orgId: 26, name: "org-a" }];
  const fakeRequest: GrafanaRequestFn = async (url) => {
    if (url.endsWith("/api/user/orgs")) {
      orgFetches++;
      return { status: 200, body: JSON.stringify(orgs) };
    }
    return { status: 200, body: JSON.stringify([]) };
  };
  const client = createGrafanaClient(
    { baseUrl: "https://grafana.internal", token: "tok" },
    fakeRequest
  );

  await client.searchDashboards({ org: "org-a" });
  assert.equal(orgFetches, 1);
  await client.searchDashboards({ org: "org-a" });
  assert.equal(orgFetches, 1);

  orgs = [...orgs, { orgId: 77, name: "org-new" }];
  await client.searchDashboards({ org: "org-new" });
  assert.equal(orgFetches, 2);

  await assert.rejects(
    () => client.searchDashboards({ org: "missing" }),
    /organization "missing" not found/
  );
  assert.equal(orgFetches, 3);
});

test("validateLokiQuery enforces narrow equality selectors and blocks match-everything filters", () => {
  assert.equal(
    validateLokiQuery('{service="api"} |= "err"'),
    '{service="api"} |= "err"'
  );
  assert.equal(
    validateLokiQuery('{kubernetes_cluster="c1", kubernetes_namespace="kube-system"}'),
    '{kubernetes_cluster="c1", kubernetes_namespace="kube-system"}'
  );
  assert.equal(
    validateLokiQuery('sum by (version) (count_over_time({service="api"}[30m]))'),
    'sum by (version) (count_over_time({service="api"}[30m]))'
  );

  for (const bad of [
    "",
    "plain text without selector",
    '{kubernetes_cluster="cluster01-tmf"}',
    '{service=~".*"}',
    '{service!="foo"}',
    '{service=""}',
    '{service="api"} |~ ".*"',
    '{service="api"} |~ `.*`',
    '{service="api"} |~ ".+"',
    '{service="api"} |= ""',
  ]) {
    assert.throws(() => validateLokiQuery(bad), Error, bad);
  }
});

test("queryLoki rejects >24h spans, inverted ranges, and caps concurrent in-flight queries", async () => {
  let activeLoki = 0;
  let maxConcurrentLoki = 0;
  let releaseFirst: (() => void) | undefined;
  let firstCall = true;

  const fakeRequest: GrafanaRequestFn = async (url) => {
    if (url.endsWith("/api/frontend/settings")) {
      return {
        status: 200,
        body: JSON.stringify({
          datasources: { Loki: { id: 11, uid: "loki-uid", name: "Loki", type: "loki" } },
        }),
      };
    }
    activeLoki += 1;
    maxConcurrentLoki = Math.max(maxConcurrentLoki, activeLoki);
    try {
      if (firstCall) {
        firstCall = false;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      } else {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return { status: 200, body: JSON.stringify({ status: "success", data: {} }) };
    } finally {
      activeLoki -= 1;
    }
  };

  const client = createGrafanaClient(
    { baseUrl: "https://grafana.internal", token: "tok" },
    fakeRequest,
    { maxLokiInFlight: 2, lokiQueueTimeoutMs: 500 }
  );

  await assert.rejects(
    () =>
      client.queryLoki({
        query: '{service="api"}',
        start: "2026-12-01T00:00:00Z",
        end: "2026-12-02T00:00:01Z",
      }),
    /24h limit/
  );
  await assert.rejects(
    () =>
      client.queryLoki({
        query: '{service="api"}',
        start: "2026-12-02T01:00:00Z",
        end: "2026-12-02T01:00:00Z",
      }),
    /earlier than end time/
  );

  const p1 = client.queryLoki({ query: '{service="api"}' });
  const p2 = client.queryLoki({ query: '{service="api"}' });
  const p3 = client.queryLoki({ query: '{service="api"}' });
  await new Promise((resolve) => setTimeout(resolve, 25));
  releaseFirst?.();
  await Promise.all([p1, p2, p3]);
  assert.equal(maxConcurrentLoki, 2);

  // Queue timeout surfaces Loki busy error.
  let holdForever: (() => void) | undefined;
  const busyClient = createGrafanaClient(
    { baseUrl: "https://grafana.internal", token: "tok" },
    async (url) => {
      if (url.endsWith("/api/frontend/settings")) {
        return {
          status: 200,
          body: JSON.stringify({
            datasources: { Loki: { id: 11, uid: "loki-uid", name: "Loki", type: "loki" } },
          }),
        };
      }
      await new Promise<void>((resolve) => {
        holdForever = resolve;
      });
      return { status: 200, body: JSON.stringify({ status: "success", data: {} }) };
    },
    { maxLokiInFlight: 1, lokiQueueTimeoutMs: 25 }
  );
  const holder = busyClient.queryLoki({ query: '{service="api"}' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await assert.rejects(
    () => busyClient.queryLoki({ query: '{service="api"}' }),
    /Loki busy/
  );
  holdForever?.();
  await holder;
});

test("validateLokiQuery checks every stream selector, not just the first", () => {
  const multi =
    'sum(count_over_time({service="api"}[1h])) / sum(count_over_time({service="api"} |= "error" [1h]))';
  assert.equal(validateLokiQuery(multi), multi);
  // Braces inside quoted and backtick strings are not selectors.
  const templated = '{app="web"} | line_format "{{.msg}}" |~ `{x}`';
  assert.equal(validateLokiQuery(templated), templated);

  for (const bad of [
    'count_over_time({service="api"}[1h]) or count_over_time({env=~".+"}[1h])',
    'count_over_time({service="api"}[1h]) and count_over_time({kubernetes_cluster="c1"}[1h])',
    'sum(rate({service="api"}[5m])) + sum(rate({service=""}[5m]))',
    '{service="api"} or {',
  ]) {
    assert.throws(() => validateLokiQuery(bad), Error, bad);
  }
});

async function withLocalHttpsServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (baseUrl: string, agent: https.Agent) => Promise<void>
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xtack-grafana-https-"));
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

test("defaultHttpsRequest aborts responses over the byte cap and enforces a total deadline", async () => {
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
        () => defaultHttpsRequest(`${baseUrl}/big`, { headers: {}, agent, maxBytes: 1024 }),
        /Grafana response exceeded 1024 bytes/
      );

      const startedAt = Date.now();
      await assert.rejects(
        () => defaultHttpsRequest(`${baseUrl}/drip`, { headers: {}, agent, timeoutMs: 200 }),
        /Grafana request timed out after 200ms/
      );
      assert.ok(Date.now() - startedAt < 900, "deadline must fire before the drip finishes");
    }
  );
});
