---
name: xtack-investigate
description: Investigates a bug, regression, or production incident using the read-only investigator role across Grafana telemetry, Phabricator tickets, and codebase traces. Use when diagnosing why something fails (e.g., /xtack-investigate T12345 or /xtack-investigate <symptom>).
---

# xtack-investigate

Establish a proven root cause in English before writing any fix.

## Steps

1. **Gather Inputs**: accept a symptom description, error log, or ticket (`T<num>` / `ticket_<Txxxx>.md`). If a Phabricator ticket ID is given and no local context exists yet, fetch it with `phab_get_task`.
2. **Delegate to `investigator`** (`agents/investigator.md` + `personas/investigator.md`):
   - Keep this phase strictly **read-only**.
   - If Grafana MCP is configured, inspect relevant signals using `grafana_list_orgs`, `grafana_search_dashboards`, `grafana_get_dashboard`, `grafana_list_alerts`, `grafana_list_datasources`, `grafana_query_prometheus`, and `grafana_query_loki` (pass `org` when targeting a specific Grafana organization). If Grafana credentials/certs are missing or expired, state that explicitly and inspect codebase + logs/tickets available locally.
   - Trace the exact execution path and callers in the codebase.
3. **Require Evidence Separation**:
   - Present **Observed Evidence** (exact logs, metrics, timestamps, `file:line` traces) separately from **Hypotheses**.
   - State the **Root Cause** and the **Smallest Scoped Fix** (plus how to reproduce and verify it).
4. **Update Ticket Context (optional)**: if `ticket_<Txxxx>.md` exists, offer to append the confirmed root cause and updated verification steps before handing off to `developer`.
