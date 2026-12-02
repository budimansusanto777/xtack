---
name: xtack-investigate
description: Investigates a bug, regression, or production incident using parallel read-only tracks across Grafana telemetry, Phabricator tickets, and codebase traces. Use when diagnosing why something fails (e.g., /xtack-investigate T12345 or /xtack-investigate <symptom> org=payments since=2h).
---

# xtack-investigate

Establish a proven root cause in English before writing any fix.

## Steps

1. **Parse Inputs & Hints**:
   - Accept a symptom description, error log, stack trace, or ticket (`T<num>` / `ticket_<Txxxx>.md`).
   - Extract optional scope hints when provided: `org=<grafana-org>` and time window `since=<duration>` (default `since=2h` when querying Grafana unless a date or window is stated).
2. **Choose Execution Path**:
   - **Quick local path**: if the failure clearly points to 1 or 2 local files or unit tests and needs neither Grafana telemetry nor Phabricator history, inspect those files directly without subagent startup overhead.
   - **Parallel fan-out (default for incidents, regressions, or ticket/Grafana failures)**: launch read-only subagents concurrently in a single turn:
     - **Track 1 (`investigator`: Telemetry & Ticket)**: focus only on Phabricator (`phab_get_task` / `phab_search_tasks`) and Grafana MCP. In turn 1, call discovery tools (`grafana_list_orgs`, `grafana_list_datasources`, `grafana_list_alerts`) in parallel unless `org` or datasource is already known, then run targeted `grafana_query_prometheus` / `grafana_query_loki` within the bounded window. Skip deep codebase reading here. If Grafana credentials or certs are missing or expired, report that gap immediately.
     - **Track 2 (`explorer`: Codebase & Regression Trace)**: run concurrently to trace the entrypoint, callers, error handling, relevant tests, and recent `git log` commits for the failing path (use a lighter/faster model when the runtime supports it for pure file search).
     - **Track 3 (optional, multi-service/module)**: launch one extra parallel `explorer` track per independent module or service when the symptom spans boundaries.
3. **Synthesize with Evidence Separation**:
   - Merge findings from all tracks into **Observed Evidence** (exact logs, metrics, timestamps, `file:line` traces, and commits) strictly separated from **Hypotheses**.
   - State the **Root Cause** (or explicit data gaps) and the **Smallest Scoped Fix** (plus how to reproduce and verify it). Never edit production code during this phase.
4. **Update Ticket Context (optional)**: if `ticket_<Txxxx>.md` exists, offer to append the confirmed root cause and updated verification steps before handing off to `developer`.
