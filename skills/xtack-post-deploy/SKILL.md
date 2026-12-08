---
name: xtack-post-deploy
description: Compares an old and new production version over a recent time window (default 30m) using Grafana MCP telemetry to detect new errors, latency/RPS regressions, and DB lock pressure.
---

# Post-Deployment Production Analysis

Compare `old` vs `new` deployment versions over a short recent window (`15m` or `30m`, default `30m`) using the `investigator` role and Grafana MCP tools.

## Arguments

Accept key=value or natural parameters:
- `service=<name>` (required)
- `old=<version>` and `new=<version>` (required)
- `window=15m|30m` (default `30m`)
- `env=<environment>` (default `prod`)
- `org=<grafana-org>` (optional; defaults to `GRAFANA_ORG` or `grafana_list_orgs` discovery)
- `query=<loki-selector-or-labels>` (optional; either a full Loki selector/query such as `{environment="prod",product="payments",service="orders-api",team="core"}` or `key=value` extra labels)

## Execution Steps

1. **Load Persona & Context**:
   - Load `personas.local/investigator.md` if present, else `personas/investigator.md`.
   - Check workspace `MEMORY.md` (if present) for any saved service selectors, orgs, or version label conventions for `<service>`.

2. **Tool Budget & Completion**:
   - Use Grafana MCP only; never call `gcp_*` MCP tools.
   - Keep tool calls lean (target <= 10 tool calls total) so headless runs always have headroom to write the final report.
   - Do not read MCP schemas for tools you will not use.
   - If `query` already provides a Loki selector `{...}`, run at most 2 Loki queries (error logs + version/volume check) and at most 2-3 Prometheus queries (RPS, latency, 5xx, plus lock if found in one dashboard lookup). Do not repeatedly fetch unrelated dashboards.
   - Never stop without writing the 4-section Markdown report; if a non-fatal tool fails (missing `personas.local/investigator.md` or an empty dashboard), note the gap in **Caveats** and report all collected Grafana findings.
   - If `old` and `new` are identical, explicitly note that both version inputs match and provide a single-version health snapshot over the requested `window`.

3. **Resolve Query & Labels**:
   - If `query` starts with `{`, use that Loki selector/query directly as the base for `grafana_query_loki` (injecting or filtering by version and the requested time window).
   - If `query` contains `key=value` pairs, combine them with `service` and `environment`.
   - Otherwise, discover dashboards and datasources via `grafana_list_orgs`, `grafana_search_dashboards`, `grafana_get_dashboard`, and `grafana_list_datasources` so metric/log queries come from real dashboards rather than guessed names.

4. **Compare `old` vs `new` (Last 15-30 Minutes)**:
   - **New Errors**: query logs for both `old` and `new`, group by error signature/message, and isolate errors that appear **only in `new`**.
   - **Latency & RPS**: compare p50/p95/p99 latency, RPS, and 5xx error rate. If both versions are live simultaneously (canary/rolling), compare side-by-side in the same window; if `old` is already scaled down, compare `new` in the last `window` against `old` in the `window` immediately before rollout, noting any traffic volume difference (*Explain the Number*).
   - **Locks & Saturation**: compare DB lock wait, connection pool usage, or CPU/memory if available in Grafana dashboards.

5. **Report Format**:
   1. **Verdict**: `HEALTHY` | `WATCH` | `ROLLBACK_RECOMMENDED` (one-line reason).
   2. **New Errors (`<new>` only)**: grouped signatures, counts (`new` vs `old`), and sample endpoint/message.
   3. **Metrics Comparison (`<old>` vs `<new>`)**: concise table for RPS, Latency (p50/p95/p99), 5xx Rate, and DB Lock/Saturation with deltas.
   4. **Caveats & Discovered Selectors**: traffic/sample-size caveats and the exact Loki/PromQL selector used so it can be reused or saved to `MEMORY.md`.
