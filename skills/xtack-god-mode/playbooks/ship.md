# Playbook: Ship (Phabricator or GitHub)

Use when local changes are ready to verify and submit via `arc diff` (Phabricator), `gh pr create` (GitHub), or local commit only.

## Steps

1. **Pre-Flight Verification Gate (`VERIFYING`, `verifier`)**:
   - Run fresh-context `verifier` (reuse recent passing `/xtack-verify` only if `git diff HEAD` and working tree have zero edits since that verification).
   - Confirm `git ls-files 'ticket_*.md' 'ticket-*.md'` and `git diff --cached --name-only` include no ticket scratch files.
   - If status is `NOT READY`, enter the `developer` <-> `verifier` loop (max 3 rounds) or stop (`BLOCKED`).

2. **Detect Target Platform & Draft Description (`READY_TO_SHIP`)**:
   - When linked to a ticket ID (such as `T12345`), always prefix `Title` (and the commit subject used by `arc diff --verbatim`) with `<TicketID> - ` (for example, `T12345 - Retire unused payment reminder configs`).
   - Detect target from user instruction or repository tooling:
     - **Phabricator (`arc diff`)**: draft `Title`, `Summary`, `Test Plan` (exact commands and observed results), and `Ref T<num>` (only if tied to `Txxxx`). Check `git status --short` and `git config arc.base` (or the remote default branch such as `origin/master` / `origin/main`) so the confirmed command passes an explicit base revision, `--verbatim`, and `--no-ansi` (adding `--allow-untracked` only when remaining untracked files are expected local scratch files such as `ticket-*.md`, preventing interactive stdin hangs).
     - **GitHub (`gh pr create`)**: check `command -v gh` and `gh auth status`. Draft `Title`, `Summary`, `Test Plan`, and `Closes #<num>` (if tied to a GitHub issue).
     - **Local commit only**: draft commit message and stop after user-confirmed commit if no PR/Diff is requested.

3. **Payload-Bound Confirmation Gate (`AWAITING_CONFIRMATION`)**:
   - Show the user the exact command (`arc diff ...` or `gh pr create ...`), target base branch, and exact drafted description.
   - Record `External Ops: pending` in `ticket-*.md` `## Progress`.
   - **Never run `arc diff`, `gh pr create`, or `git push` without explicit user confirmation.** If any title, body, or target changes after confirmation, ask for confirmation again.

4. **Execute & Pre-Retry Duplicate Check (`SHIPPED`)**:
   - Run the confirmed command.
   - If network timeout or ambiguous failure occurs, mark `External Ops: ambiguous` in `ticket-*.md` and **check whether the Diff/PR already exists** (`gh pr list` / remote status) before retrying. Never auto-retry external writes blindly.
   - On success, update `ticket-*.md` `## Progress` to `Current State: SHIPPED` with the resulting URL/ID.
