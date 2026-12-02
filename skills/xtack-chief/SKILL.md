---
name: xtack-chief
description: Routes any engineering request through the chief orchestrator role, which selects and spawns the right specialist xtack roles automatically (including full Txxxx delivery up to the arc diff confirmation gate). Use when unsure which role or skill to invoke or to run /xtack-chief T1234 end-to-end.
---

# xtack-chief

Let `chief` classify the request, pick the right specialist role(s), and coordinate execution.

## Steps

1. **Adopt `chief` Contract**: follow `agents/chief.md` and load `personas.local/chief.md` (or `personas/chief.md`).
2. **Classify & Route**:
   - Inspect the user's goal and any referenced IDs (`Txxxx`, `Dxxxx`, file paths, error logs).
   - **End-to-end ticket default**: if the user passes a Maniphest task (`Txxxx`) to build or fix (including bare `/xtack-chief T1234`) without asking for read-only inspection only, run the full delivery sequence continuously:
     1. `/xtack-ticket <Txxxx>` via `explorer` to write/refresh `ticket_<Txxxx>.md` (skip if `ticket_<Txxxx>.md` is already present and current).
     2. `/xtack-plan` via `architect` only when the change is non-trivial, saving `## Implementation Plan` into `ticket_<Txxxx>.md` (skip for small, obvious changes).
     3. `/xtack-develop <Txxxx>` to fetch the base branch, create `<Txxxx>-<feature-name>`, implement changes + behavior tests via `developer`, and run checks.
     4. `/xtack-review` via `verifier` in a fresh context to audit the diff and re-verify tests/lint/build.
     5. `/xtack-ship` to draft `Summary`, `Test Plan`, and `Ref T<num>` and stop at the mandatory confirmation gate before running `arc diff`.
   - For other intents, select the minimal sequence of specialist roles (`challenger`, `explorer`, `investigator`, `architect`, `developer`, `verifier`, `reviewer`).
   - Pause mid-pipeline only when blocking `## Open Questions` require a user decision, the git working tree has dirty non-ticket edits before branching, checks fail with unresolvable blockers, or at the final `arc diff` confirmation gate.
3. **Delegate with Strict Scope**:
   - Pass each spawned subagent/role only the context it needs, its read/write boundaries, and what verified output it must return.
   - Respect read-only roles, never stage or commit `ticket_*.md`, and never bypass `verifier` or the confirmation gate before `arc diff`.
4. **Synthesize**: return a concise summary of what ran, what was verified, and the exact confirmation or decision needed next.
