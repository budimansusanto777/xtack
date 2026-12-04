# Playbook: Bug Fix and Incident Repair

Use for bugs, regressions, or production errors from `Txxxx`, `ticket-*.md`, pasted error logs/stack traces, or freeform symptoms (with optional `org=` and `since=`).

## Steps

1. **Diagnose (`INVESTIGATING`, `investigator` + `explorer`)**:
   - **Quick local path**: if the failure clearly points to 1-2 local files and needs neither Grafana telemetry nor Phabricator history, inspect directly without subagent overhead.
   - **Parallel fan-out (incidents, regressions, Grafana/Phabricator)**: launch read-only tracks concurrently:
     - Track 1 (`investigator`): Phabricator (`phab_get_task` if `Txxxx` given, else skip) + Grafana (`grafana_*` using `org=` and `since=`, default `since=2h`). Enforce *Explain the Number* for any latency/throughput/error-rate metric.
     - Track 2+ (`explorer`): trace code entrypoints, callers, error handling, tests, and recent `git log` commits (add extra `explorer` track per truly independent service if cross-service).
   - Separate **Observed Evidence** from **Hypotheses** and state the proven **Root Cause** (or missing data gaps).

2. **Context File (`CONTEXT_LOADING`, single writer)**:
   - Write or update `ticket-T<num>.md`, `ticket-gh-<num>.md`, or `ticket-<slug>.md` with root cause, reproduction steps, acceptance criteria, and `## Progress`.
   - Re-assess Risk (`Normal` vs `High-Risk`) and set state `IMPLEMENTING`.

3. **Reproduce-First & Root-Cause Fix (`IMPLEMENTING`, single `developer`)**:
   - Run branch preflight (`git status --porcelain`, no `git reset --hard` / `git clean`, branch `T<num>-<slug>` or `fix/<slug>` from `origin/<base>`).
   - **Mandatory Reproduce-First gate**: write the smallest failing regression test or deterministic reproduction check *before* editing production code (if local reproduction is impossible, state why explicitly before editing).
   - Implement the minimal root-cause fix (*Fix Root Causes* + *Subtract Before You Add*). Never swallow errors or patch symptoms.
   - Verify the reproduction test and related test/lint/build suite pass, then update `## Progress`.

4. **Fresh-Context Verification Loop (`VERIFYING`, `verifier`, max 3 rounds)**:
   - Pass only `ticket-*.md`, `git diff`, source files, and observed command output to fresh-context `verifier`.
   - Re-assess Risk on final diff; if High-Risk, trigger `challenger` + `verifier` (`playbooks/interrogate.md`).
   - Enforce the 3-round loop and circuit breakers (stop immediately on env failures, repeat blockers across 2 rounds, or round-3 failure).

5. **Ship (`AWAITING_CONFIRMATION` -> `SHIPPED`, `playbooks/ship.md`)**:
   - Execute `playbooks/ship.md` with confirmation gate before `arc diff` or `gh pr create`.
