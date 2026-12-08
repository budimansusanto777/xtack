---
name: xtack-review-pr
description: Fetches another author's Phabricator Differential (Dxxxx) or GitHub PR (#123, owner/repo#123, URL) and produces structured, severity-filtered peer review findings in English using the reviewer role (plus optional challenger via --deep) saved for Workbench UI posting. Use when reviewing someone else's Differential or GitHub PR (e.g., /xtack-review-pr D12345 or /xtack-review-pr owner/repo#123 --deep).
---

# xtack-review-pr

Review a teammate's Phabricator Differential (`Dxxxx`) or GitHub PR, scale review depth automatically by complexity and risk, and save structured findings for Workbench UI inline posting.

## Steps

1. **Parse Target & Severity Levels**:
   - **Phabricator Differential**: `D<num>`, numeric ID when in Phabricator context, or Phabricator `.../D<num>` URL.
   - **GitHub PR**: `#<num>`, `<owner>/<repo>#<num>`, or `https://github.com/<owner>/<repo>/pull/<num>`.
   - Parse optional `--level=...` filter (`high`, `medium`, `low`; aliases: `blocking` -> `high`, `design` -> `medium`, `nit` -> `low`; default `high,medium,low` unless overridden in `personas.local/reviewer.md`), optional `--deep` flag (explicitly pairs `challenger` alongside `reviewer`), and optional `--summary` / `--full` diff loading flags.

2. **Fetch Diff & Metadata (Read-Only)**:
   - **Phabricator (`--full`, default unless `--summary` or preset `summary` mode is active)**: call `phab_get_diff` (`include_raw_diff: true`), plus `phab_get_task` if a `Txxxx` task is linked.
   - **Phabricator (`--summary` or preset `diffMode=summary`)**: call `phab_get_diff` with `include_raw_diff: true, summary_only: true` first to inspect `fileSummary` (`path`, `additions`, `deletions`), then call `phab_get_diff` with `files: [...]` only for relevant code/config files (skipping lockfiles, generated files, and repetitive boilerplate). Original hunk line numbers remain intact for accurate inline comments.
   - **GitHub**: discover `gh` via `PATH` (`command -v gh`) and verify auth (`gh auth status`) first. Fetch PR metadata (`gh pr view <ref> --json number,title,body,url,headRefOid,baseRefName,headRefName,files,comments,reviews`) and unified diff (`gh pr diff <ref>`, or in `summary` mode inspect `files` / `gh pr diff <ref> --stat` first and fetch `gh pr diff <ref> -- <paths>`). Resolve `owner/repo` via `gh repo view` if `#<num>` omitted it. Stop with an actionable error if `gh` is missing or unauthenticated.
   - Also inspect surrounding functions, callers, and tests locally when the target repository is checked out.

3. **Assess Complexity & Risk (Automatic Agent Sizing)**:
   - Exclude lockfiles and build outputs (`dist/`) when sizing; keep test snapshots counted when checking behavior changes.
   - **Small / Medium (`<= 8` code files AND `<= 400` changed lines, or 1 module)**: run **1 `reviewer`**.
   - **Large (`>= 9` code files OR `> 400` changed lines across `>= 2` independent modules where splitting adds real value)**: split read-only by disjoint module across **at most 2 parallel `reviewer` tracks**, then merge and deduplicate. Never split mechanical changes like renames or repetitive env configs unnecessarily.
   - **High-Risk focus (no automatic `challenger`)**: when a diff touches auth/mTLS/secrets/trust boundaries, migrations/data loss, billing/idempotency, concurrency/state machines, or public API/K8s/MCP contracts, have `reviewer` explicitly audit rollout and worst-case failure modes inside its own pass. Pair `challenger` **only when `--deep` is explicitly requested** by the user.
   - **Bounded parallel handoff**: when spawning parallel `reviewer` or `challenger` subagents, pass each track the exact diff slice, verified local repository root, and existing file list so subagents never waste turns guessing non-existent paths or running broad web searches.
   - **Strict grounding rule**: never post or emit speculative comments; every finding must trace to verified diff lines or local callers/tests.

4. **Save Structured Review (`schemaVersion: 1`)**:
   - Save JSON under `<xtack-repo>/reviews.local/<reviewKey>.json` (or the directory specified by `[xtack reviews dir: ...]` when running in Workbench UI; fallback `$XTACK_INSTALL_DIR/reviews/<reviewKey>.json` when writable). Workbench UI loads both directories automatically, while `reviews.local/` avoids protected `~/.gemini/` write denials in headless CLI runs:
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
   - Never submit comments automatically; always print the full structured review summary in chat even if saving the JSON file is blocked, and report the saved file path when saved so the user can edit, filter, save as draft/pending review, or publish via `./scripts/ui.sh` (**PR Reviews** tab).
