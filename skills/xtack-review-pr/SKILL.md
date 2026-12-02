---
name: xtack-review-pr
description: Fetches another author's Phabricator Differential (Dxxxx) via MCP and produces structured, ready-to-paste peer review comments in English using the reviewer role. Use when reviewing someone else's PR/Differential (e.g., /xtack-review-pr D12345).
---

# xtack-review-pr

Review a teammate's Phabricator Differential (`Dxxxx`) and draft actionable English review comments.

## Steps

1. **Normalize Revision ID**: accept `D<num>` or numeric revision ID. If missing, ask the user.
2. **Fetch Differential via MCP**:
   - Call `phab_get_diff` with `include_raw_diff: true` to retrieve metadata, existing comments/transactions, and the raw patch.
   - If the Differential references a Maniphest task (`Txxxx`), optionally call `phab_get_task` for requirement context.
3. **Inspect Local Codebase Context**:
   - Read surrounding functions, callers, and tests in the workspace when available so comments reflect real codebase behavior.
4. **Delegate to `reviewer`** (`agents/reviewer.md` + `personas/reviewer.md`):
   - Stay strictly **read-only**; never modify files or post comments automatically.
   - Output **Overview**, **Blocking**, **Design & Maintainability**, and **Nit** comments with `file:line` and concrete suggestions ready to paste into Phabricator.
