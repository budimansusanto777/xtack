---
name: xtack-verify
description: Independent fresh-context quality gate for your local git diff (supporting both Phabricator and GitHub PR workflows) using the verifier role (plus challenger on High-Risk diffs or --deep). Use before shipping to prove tests/lint/build pass and catch bugs or AI slop.
---

# xtack-verify

Audit your own local changes objectively in a fresh context before shipping via `arc diff` or `gh pr create`.

## Steps

1. **Gather Isolated Verification Inputs**:
   - Inspect `git status --porcelain` and `git diff` (or `git diff origin/<base>...HEAD` for branch commits).
   - Check gitignored ticket hygiene explicitly: run `git ls-files 'ticket_*.md' 'ticket-*.md'` and `git diff --cached --name-only` (because gitignored files are hidden from `git status --short`).
   - Locate matching `ticket-*.md` / `ticket_*.md` in the workspace root. If working on a GitHub PR branch, optionally check open PR base branch and CI status via `gh pr view` / `gh pr checks`.
   - **Strict isolation**: pass to `verifier` only `ticket-*.md`, `git diff`, relevant source files, and command output; never pass `developer` reasoning or chat defenses.

2. **Re-Assess Risk & Size (`Normal` vs `High-Risk`)**:
   - Run **1 fresh-context `verifier`** by default (do not allow `verifier` to edit production code).
   - Automatically activate **`challenger` + `verifier` adversarial pairing** (`skills/xtack-god-mode/playbooks/interrogate.md` Mode B) if `--deep` is requested or the diff touches **High-Risk** areas (auth/mTLS/secrets/trust boundaries, migrations/data loss, billing/idempotency, concurrency/state machines, breaking public/MCP contracts).

3. **Execute Mandatory Checks (*Prove It Works* & *Explain the Number*)**:
   - `verifier` must read actual modified files and callers, verify each acceptance criterion individually, and run real test, lint, and build commands (never assume `READY` solely because tests pass).
   - Flag any tracked or staged `ticket_*.md` / `ticket-*.md` files as a `Blocker`, and inspect Diff Hygiene (unused code, out-of-scope edits, AI-slop comments/prose).
   - Separate output strictly into **Verified Findings** (`Blocker` vs `Minor`), **Suspected Findings**, and **Environment Blockers**.

4. **Report Verdict & Retry Policy**:
   - Present `Ship Readiness` (`READY` / `NOT READY`), exact checks executed with observed output, and `file:line` references.
   - If `NOT READY`, hand verified `Blocker` items back to a single `developer` (max 3 rounds; stop early if the same blocker repeats across 2 consecutive rounds, or immediately on environment/credential failures without consuming a coding round).
