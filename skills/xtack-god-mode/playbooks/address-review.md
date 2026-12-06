# Playbook: Address PR Review Comments

Use when a teammate has left review comments on your Phabricator Differential (`Dxxxx`) or GitHub PR (`#N`, URL) and you want to resolve them systematically.

The Workbench UI's **Address Comments** button (PR Reviews tab) seeds a new chat turn as `/xtack-god-mode address-review <Dxxxx or owner/repo#N>` followed by a `Review findings summary:` block listing each saved finding's level, location, and comment text; treat that summary as a starting point and still re-fetch live comments in step 1.

## Steps

1. **Fetch Review Feedback (`CONTEXT_LOADING`, `explorer`)**:
   - **Phabricator (`Dxxxx`)**: call `phab_get_diff` to read active comments and inline threads.
   - **GitHub PR (`#N` / URL / current branch)**: check `command -v gh` and `gh auth status`, then run `gh pr view <ref> --json number,title,url,headRefName,baseRefName,comments,reviews` and fetch inline review comments via `gh api repos/{owner}/{repo}/pulls/{number}/comments`.
   - Load or create matching `ticket-*.md` and record incoming comments and `Current State: IMPLEMENTING`.

2. **Validate Each Comment Before Coding**:
   - Inspect surrounding code and callers for each comment (*Fix Root Causes*, never apply blind workarounds if a reviewer's assumption mismatches reality).
   - If a comment requires an ambiguous product or breaking API change, pause (`BLOCKED`) and clarify with the user.

3. **Implement Fixes (`IMPLEMENTING`, single `developer`)**:
   - Verify branch matches the PR/Differential branch (`git branch --show-current`).
   - Apply scoped fixes and update/add behavior tests for every valid comment.
   - Update `## Progress` in `ticket-*.md`.

4. **Fresh-Context Verification Loop (`VERIFYING`, `verifier`, max 3 rounds)**:
   - Audit local diff against both `ticket-*.md` and each addressed review comment, run real tests/lint/build, and check gitignored `ticket-*.md` hygiene (`git ls-files`).

5. **Update PR / Differential (`AWAITING_CONFIRMATION` -> `SHIPPED`)**:
   - Present exact changes, check results, and update command (`arc diff` or `git push` to PR branch).
   - **Wait for explicit payload-bound confirmation** before pushing or updating the Differential.
