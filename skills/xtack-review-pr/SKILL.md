---
name: xtack-review-pr
description: Fetches another author's Phabricator Differential (Dxxxx) or GitHub PR (#123, owner/repo#123, URL) and produces structured, severity-filtered peer review findings in English using the reviewer role (plus challenger on Large/High-Risk diffs) saved for Workbench UI posting. Use when reviewing someone else's Differential or GitHub PR (e.g., /xtack-review-pr D12345 or /xtack-review-pr owner/repo#123).
---

# xtack-review-pr

Review a teammate's Phabricator Differential (`Dxxxx`) or GitHub PR, scale review depth automatically by complexity and risk, and save structured findings for Workbench UI inline posting.

## Steps

1. **Parse Target & Severity Levels**:
   - **Phabricator Differential**: `D<num>`, numeric ID when in Phabricator context, or Phabricator `.../D<num>` URL.
   - **GitHub PR**: `#<num>`, `<owner>/<repo>#<num>`, or `https://github.com/<owner>/<repo>/pull/<num>`.
   - Parse optional `--level=...` filter (`high`, `medium`, `low`; aliases: `blocking` -> `high`, `design` -> `medium`, `nit` -> `low`; default `high,medium,low` unless overridden in `personas.local/reviewer.md`).

2. **Fetch Diff & Metadata (Read-Only)**:
   - **Phabricator**: call `phab_get_diff` (`include_raw_diff: true`), plus `phab_get_task` if a `Txxxx` task is linked.
   - **GitHub**: discover `gh` via `PATH` (`command -v gh`) and verify auth (`gh auth status`) first. Fetch PR metadata (`gh pr view <ref> --json number,title,body,url,headRefOid,baseRefName,headRefName,files,comments,reviews`) and unified diff (`gh pr diff <ref>`). Resolve `owner/repo` via `gh repo view` if `#<num>` omitted it. Stop with an actionable error if `gh` is missing or unauthenticated.
   - Also inspect surrounding functions, callers, and tests locally when the target repository is checked out.

3. **Assess Complexity & Risk (Automatic Agent Sizing)**:
   - Exclude lockfiles and build outputs (`dist/`) when sizing; keep test snapshots counted when checking behavior changes.
   - **Small (`<= 8` code files AND `<= 400` changed lines AND 1 module)**: run **1 `reviewer`**.
   - **Large (`>= 9` code files OR `> 400` changed lines OR `>= 2` independent modules where splitting adds real value)**: split read-only by disjoint module across **2-3 parallel `reviewer` tracks**, then merge and deduplicate. Never split mechanical changes like renames unnecessarily.
   - **High-Risk (any size touching auth/mTLS/secrets/trust boundaries, migrations/data loss, billing/idempotency, concurrency/state machines, or public API/MCP contracts)**: automatically pair `challenger` alongside `reviewer` to hunt worst-case failure modes.
   - **Strict grounding rule**: never post or emit speculative comments; every finding must trace to verified diff lines or local callers/tests.

4. **Save Structured Review (`schemaVersion: 1`)**:
   - Save JSON under `$XTACK_INSTALL_DIR/reviews/<reviewKey>.json` (default `~/.gemini/config/plugins/xtack/reviews/<reviewKey>.json`) (fallback `reviews.local/<reviewKey>.json`):
     - Phabricator: `<reviewKey>` = `D<num>`.
     - GitHub: `<reviewKey>` = `gh-<owner>-<repo>-<prNum>` (using only `[A-Za-z0-9_.-]`).
   - JSON shape:
     ```json
     {
       "schemaVersion": 1,
       "provider": "phabricator",
       "revisionId": "D12345",
       "diffId": 67890,
       "repo": null,
       "prNumber": null,
       "commitId": null,
       "title": "...",
       "uri": "https://...",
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
           "side": "RIGHT",
           "startLine": null,
           "startSide": null,
           "content": "Ready-to-paste English comment without em dashes.",
           "selected": true
         }
       ]
     }
     ```
   - For GitHub PRs, set `provider: "github"`, `diffId: null`, `repo: "owner/repo"`, `prNumber: <num>`, `commitId: "<headRefOid>"`, `side: "RIGHT"` (new/post-patch line) or `"LEFT"` (deleted/old line), and optional `startLine` + `startSide` for multiline comments.
   - For general/test-plan comments not anchored to a single diff line, set `filePath: null` and `lineNumber: null`.
   - Never submit comments automatically; report the saved file path and tell the user they can edit, filter, save as draft/pending review, or publish via `./scripts/ui.sh` (**PR Reviews** tab).
