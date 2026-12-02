---
name: xtack-review
description: Performs an independent fresh-context audit of local uncommitted or branch changes using the verifier role before shipping. Use to verify git diff against ticket requirements, run real tests/lint/build, and catch bugs or AI slop.
---

# xtack-review

Verify local changes objectively with fresh eyes before running `arc diff`.

## Steps

1. **Gather Diff & Context**:
   - Inspect `git status` and `git diff` (or diff against base branch if committed locally).
   - Locate any `ticket_<id>.md` in the workspace for requirement checking.
2. **Delegate to `verifier` (Fresh Context)** (`agents/verifier.md` + `personas/verifier.md`):
   - Do **not** let the verifier edit production code.
   - Have it check every changed file against acceptance criteria and surrounding callers/tests.
   - Run the project's actual test, lint, and build commands and capture observed output (*Prove It Works*).
   - Check diff hygiene: unused imports/variables, AI-slop comments, or out-of-scope edits.
3. **Report Verdict**:
   - Present `Ship Readiness` (`READY` / `NOT READY`), exact checks run, and verified `Blocker` / `Minor` findings with `file:line` references.
   - If `NOT READY`, pass the exact blockers back to `developer` to fix and re-verify.
