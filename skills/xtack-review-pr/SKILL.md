---
name: xtack-review-pr
description: Fetches another author's Phabricator Differential (Dxxxx) via MCP and produces structured, ready-to-paste peer review comments in English using the reviewer role. Use when reviewing someone else's PR/Differential (e.g., /xtack-review-pr D12345 or /xtack-review-pr D12345 --level=high,medium).
---

# xtack-review-pr

Review a teammate's Phabricator Differential (`Dxxxx`), filter by requested severity levels, and save structured findings for the Workbench UI so the user can pick and post inline comments directly to Phabricator lines.

## Steps

1. **Parse Revision ID & Levels**:
   - Accept `D<num>` or numeric revision ID. If missing, ask the user.
   - Parse optional `--level=...` filter accepting `high`, `medium`, `low` (aliases: `blocking` -> `high`, `design` -> `medium`, `nit` -> `low`).
   - Default when omitted: `high,medium,low` (unless the user configured a narrower default in `personas.local/reviewer.md`).
2. **Fetch Differential via MCP**:
   - Call `phab_get_diff` with `include_raw_diff: true` to retrieve `revision`, `diffId`, `comments`, and `rawDiff`.
   - If the Differential references a Maniphest task (`Txxxx`), optionally call `phab_get_task` for requirement context.
3. **Inspect Local Codebase Context**:
   - Read surrounding functions, callers, and tests in the workspace when available so comments reflect real codebase behavior.
4. **Delegate to `reviewer`** (`agents/reviewer.md` + `personas/reviewer.md`):
   - Stay strictly **read-only** on target codebase files and never submit Phabricator comments automatically.
   - Return **Overview** plus only the requested level sections (`High (Blocking)`, `Medium (Design & Maintainability)`, `Low (Nit)`).
5. **Save Structured Review for Workbench UI**:
   - Write JSON to `~/.gemini/config/plugins/xtack/reviews/D<num>.json` (create the directory if missing; fall back to `reviews.local/D<num>.json` only if writing under the home directory is blocked) with shape:
     ```json
     {
       "revisionId": "D12345",
       "diffId": 67890,
       "title": "...",
       "uri": "https://.../D12345",
       "levels": ["high", "medium", "low"],
       "createdAt": "ISO-8601",
       "overview": "...",
       "findings": [
         {
           "id": "f1",
           "level": "high",
           "title": "Short summary",
           "filePath": "path/from/repo/root",
           "lineNumber": 42,
           "lineLength": 1,
           "isNewFile": true,
           "content": "Ready-to-paste English comment without em dashes.",
           "selected": true
         }
       ]
     }
     ```
   - For cross-file or test-plan comments not anchored to a single line, set `filePath: null` and `lineNumber: null`.
   - Tell the user the saved path and mention they can select findings and post inline comments to Phabricator via `./scripts/ui.sh` (**PR Reviews** tab).
