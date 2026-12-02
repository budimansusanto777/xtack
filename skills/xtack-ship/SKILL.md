---
name: xtack-ship
description: Runs the final verification gate, drafts an English Phabricator Differential description (Summary, Test Plan, Ref Txxxx), and runs arc diff only after explicit user confirmation. Use when ready to ship local work to Phabricator.
---

# xtack-ship

Ship verified changes safely to Phabricator via `arc diff`.

## Steps

1. **Pre-Flight Verification Gate (`verifier`)**:
   - Ensure `git status` and `git diff` contain only intended changes and that no local `ticket_*.md` or `ticket-*.md` files are staged or committed.
   - Run the `verifier` gate (tests, lint, and build) and observe passing results. If any check fails or blockers remain, stop and report instead of shipping.
2. **Draft Differential Description (English)**:
   - Pull context from `ticket_<id>.md` (if present), `git diff`, and observed verification commands.
   - Draft:
     - **Title**: concise imperative summary.
     - **Summary**: what changed and why.
     - **Test Plan**: exact commands run and observed pass counts/results (plus any manual checks).
     - **Ref**: `Ref T<num>` if tied to a Maniphest task.
3. **Explicit Confirmation Gate**:
   - Show the user the exact `arc diff` command/target and the drafted Differential description.
   - **Never run `arc diff` without explicit user confirmation.**
4. **Execute `arc diff`**:
   - Only after confirmation, run `arc diff` (respecting the user's requested flags, e.g., `--verbatim` or message file) and report the resulting Differential URL/ID.
