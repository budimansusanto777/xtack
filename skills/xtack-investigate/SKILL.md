---
name: xtack-investigate
description: Investigates a bug, regression, or production incident using freeform description context, pasted logs, ticket-*.md, or Phabricator Txxxx across Grafana telemetry, Phabricator, and codebase traces. Use when diagnosing why something fails (e.g., /xtack-investigate checkout 500 org=payments since=2h or /xtack-investigate T12345).
---

# xtack-investigate

Establish a proven root cause in English before writing any fix, with or without a Phabricator ticket.

## Steps

1. **Parse Inputs & Direct Context**:
   - Accept any combination of: freeform symptom description, pasted error log/stack trace, `ticket-*.md` / `ticket_<id>.md`, or Phabricator task (`T<num>`).
   - Extract optional scope hints: `service=<name>`, `env=<environment>`, `org=<grafana-org>`, `since=<duration>` (default `since=2h` when querying Grafana unless stated otherwise), and `query=<loki-selector-or-labels>` (if `query` starts with `{`, use it directly as the base Loki selector for `grafana_query_loki`).
   - Use any user-supplied context (recent deploy, service name, endpoint, query terms) to narrow Grafana and codebase searches directly.

2. **Choose Execution Path**:
   - **Quick local path**: if the failure clearly points to 1-2 local files or unit tests and needs neither Grafana telemetry nor Phabricator history, inspect those files directly without subagent startup overhead.
   - **Parallel fan-out (incidents, regressions, Grafana/multi-module failures)**: launch read-only subagents concurrently:
     - **Track 1 (`investigator`: Telemetry & Ticket)**: query Phabricator (`phab_get_task` only if `Txxxx` is given or `phab_search_tasks` is helpful), Grafana MCP (`grafana_list_orgs`, `grafana_list_datasources`, `grafana_list_alerts`, then `grafana_query_prometheus` / `grafana_query_loki`), and GCP/BigQuery MCP (`gcp_list_projects`, `gcp_fetch_logs`, `gcp_fetch_metrics`, `gcp_query_promql`, `gcp_list_cloudsql`, `gcp_list_pubsub`, `bq_get_table`, `bq_dry_run`, `bq_query`) when relevant. Report missing/expired certs or auth blockers immediately.
     - **Track 2 (`explorer`: Codebase & Regression Trace)**: trace entrypoint, callers, error handling, tests, and recent `git log` commits.
     - **Track 3 (optional, multi-service)**: add 1 extra parallel `explorer` track per independent service or module.

3. **Synthesize with Evidence Separation (*Explain the Number*)**:
   - Separate **Observed Evidence** (exact logs, metrics, timestamps, `file:line` traces, commits) from **Hypotheses**.
   - Apply **Explain the Number**: never report a latency, error-rate, or throughput metric as proof without checking baseline, denominator/sample size, and ruling out measurement noise or unrelated traffic shifts.
   - State the **Root Cause** (or explicit data gaps) and the **Smallest Scoped Fix** plus deterministic reproduction steps. Never edit production code during this phase.
   - For each Grafana/Loki/GCP query used as root-cause evidence, append it to `ticket-*.md` `## Evidence` (query text, time range, tool/datasource, one-line result summary, `exploreUrl` if present). Append-only, same single-writer-per-section convention as `## Progress`.

4. **Offer Next Stage (Reusable Handoff)**:
   - Update an existing `ticket-*.md` or offer to create `ticket-<slug>.md`, run `/xtack-create-ticket` (Phabricator), or transition straight into `/xtack-god-mode` (`playbooks/bug-fix.md`) to implement and verify the fix.
