---
name: xtack-ship
description: Runs the final verification gate, drafts an English PR or Differential description (Title, Summary, Test Plan, Ref Txxxx or Closes #N), and runs arc diff or gh pr create only after payload-bound user confirmation. Use when ready to ship local work.
---

# xtack-ship

Ship verified local work safely to Phabricator (`arc diff`) or GitHub (`gh pr create`).

## Steps

1. **Pre-Flight Verification Gate (`verifier`)**:
   - Confirm `git ls-files 'ticket_*.md' 'ticket-*.md'` and `git diff --cached --name-only` contain zero ticket scratch files.
   - Run `/xtack-verify` (`verifier` gate on tests, lint, build, and acceptance criteria) unless a fresh verification just passed on the exact unchanged working tree and `HEAD`. Stop (`NOT READY` / `BLOCKED`) if any blocker remains.

2. **Detect Platform & Draft Description (English)**:
   - Pull context from `ticket-*.md` / `ticket_*.md` (if present), `git diff`, and observed check results.
   - When linked to a ticket ID (such as `T12345`), always prefix `Title` (and the commit subject used by `arc diff --verbatim`) with `<TicketID> - ` (for example, `T12345 - Retire unused payment reminder configs`).
   - **Phabricator (`arc diff`)**: draft `Title`, `Summary`, `Test Plan` (exact commands and pass counts), and `Ref T<num>` (when linked to `Txxxx`). Inspect `git status --short` and `git config arc.base` (or the default remote branch such as `origin/master` / `origin/main`) so the proposed command passes an explicit base revision and `--verbatim --no-ansi` (adding `--allow-untracked` only when remaining untracked files are expected local scratch files like `ticket-*.md`, preventing interactive stdin hangs).
   - **GitHub (`gh pr create`)**: discover `gh` via `PATH` (`command -v gh`) and check `gh auth status` first. Draft `Title`, `Summary`, `Test Plan`, and `Closes #<num>` (when linked to a GitHub issue).
   - **Local commit only**: draft commit message if the user requested committing locally without opening a PR/Diff.

3. **Payload-Bound Confirmation Gate**:
   - Display the exact command, target base branch, and drafted description.
   - Record `External Ops: pending` in `ticket-*.md` `## Progress` (single writer).
   - **Never run `arc diff`, `gh pr create`, or `git push` without explicit user confirmation.** If title, body, or target changes after approval, confirm again before executing.

4. **Execute & Pre-Retry Duplicate Check**:
   - Run the confirmed command.
   - On timeout or ambiguous failure, mark `External Ops: ambiguous` in `ticket-*.md` and check `gh pr list` or remote status before retrying; never auto-retry external writes blindly.
   - On success, update `ticket-*.md` `## Progress` to `Current State: SHIPPED` and report the created URL/ID.
