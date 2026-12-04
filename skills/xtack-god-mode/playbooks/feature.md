# Playbook: Feature Delivery

Use for new behavior or enhancements from a Phabricator task (`Txxxx`), GitHub issue (`#N`), or direct user prompt.

## Steps

1. **Context & Ticket File (`CONTEXT_LOADING`, `explorer`)**:
   - **Phabricator (`Txxxx`)**: call `phab_get_task` (plus related tasks if referenced). Target file: `ticket-T<num>.md` (keep existing `ticket_T<num>.md` if present).
   - **GitHub issue (`#N`)**: inspect via `gh issue view <num> --json title,body,comments,url` (check `command -v gh` and `gh auth status` first). Target file: `ticket-gh-<num>.md`.
   - **Direct prompt (no external ticket)**: ground the request in affected codebase paths and lock clear Acceptance Criteria with the user if ambiguous. Target file: `ticket-<kebab-slug>.md`.
   - Reuse and merge into an existing matching `ticket-*.md` / `ticket_*.md` without overwriting prior confirmed notes or `## Progress`.
   - Write standard sections: `# <ID-or-Slug>: <Title>`, `## Summary`, `## Acceptance Criteria`, `## Affected Files & Callers`, `## Open Questions`, `## Verification Plan`, and `## Progress`.

2. **Plan (`PLANNING`, `architect`, skip if trivial)**:
   - Delegate read-only to `architect` (Mode A) for changes touching multiple modules, data models, or trust boundaries.
   - Apply *Subtract Before You Add*: prefer removing dead code or reusing existing helpers over adding new layers.
   - Re-assess Risk (`Normal` vs `High-Risk`) and save `## Implementation Plan` into `ticket-*.md`.
   - If blocking `## Open Questions` remain, set state `BLOCKED` and ask the user before coding.

3. **Branch Preflight & Implementation (`IMPLEMENTING`, single `developer`)**:
   - **Preflight**: check `git status --porcelain` and `git ls-files 'ticket_*.md' 'ticket-*.md'`. Never run `git reset --hard`, `git clean`, or delete user files. Stop if unrelated modified/untracked files exist.
   - **Branch**: continue on current branch if it already matches this task; otherwise fetch `origin/<base>` (`--base=`, else `origin/HEAD`, `master`, or `main`) and create `T<num>-<slug>`, `gh-<num>-<slug>`, or `feat/<slug>`. Stop if `git fetch` fails.
   - **Implement**: 1 `developer` implements scoped changes and behavior-focused tests, runs real test/lint/build commands, and updates `## Progress` (`Last Updated`, `Next Action`).

4. **Fresh-Context Verification Loop (`VERIFYING`, `verifier`, max 3 rounds)**:
   - Spawn `verifier` in a fresh context passing **only** `ticket-*.md`, `git diff`, relevant files, and observed check results (never `developer` chat defenses).
   - Re-assess Risk on the final diff; if High-Risk, run adversarial `challenger` + `verifier` (`playbooks/interrogate.md`).
   - **Round loop**:
     - Round 1: `developer` finishes -> `verifier` audits.
     - Round 2: if `NOT READY` on verified `Blocker` findings, `developer` fixes -> `verifier` re-audits.
     - Round 3: `developer` fixes remaining blockers -> `verifier` final audit.
   - **Exit (`READY_TO_SHIP`)**: 0 `Blocker` items, checks pass after final edit, diff hygiene clean (`Minor` findings do not loop).
   - **Circuit breakers (`BLOCKED`)**: stop and escalate if still `NOT READY` after Round 3, exact same `Blocker` repeats in 2 consecutive rounds, design/requirement ambiguity requires user/architect decision, or environment/auth failure occurs (never consume a coding retry round on env failure).

5. **Ship (`AWAITING_CONFIRMATION` -> `SHIPPED`, `playbooks/ship.md`)**:
   - Execute `playbooks/ship.md` (draft summary/test plan, payload-bound confirmation, `arc diff` / `gh pr create` / local commit).
