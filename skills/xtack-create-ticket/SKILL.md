---
name: xtack-create-ticket
description: Creates a Phabricator Maniphest task (Txxxx) from user context, investigation findings, or local ticket-*.md using the explorer role and phab_create_task after explicit confirmation. Use when turning context into a tracked Phabricator ticket.
---

# xtack-create-ticket

Turn freeform context, investigation findings, or a local `ticket-*.md` file into a Phabricator Maniphest task (`Txxxx`) safely.

## Steps

1. **Gather & Enrich Context (`explorer`, read-only)**:
   - Read any referenced `ticket-*.md`, `/xtack-investigate` output, logs, or prompt description.
   - Inspect affected files, callers, and verification commands in the codebase when needed so the ticket cites concrete paths and acceptance criteria rather than vague guesses.
   - Check `phab_search_tasks` for obvious open duplicates before drafting.

2. **Draft Maniphest Task (English)**:
   - Prepare a concise **Title** and plain-English **Description** covering:
     - `Summary` (what problem or goal this addresses)
     - `Acceptance Criteria` / `Steps to Reproduce`
     - `Affected Areas` (verified paths/symbols)
     - `Verification Plan` (tests/checks expected)
   - Include optional `priority`, `project_phids`, `owner_phid`, or `parent_phid` only if specified or confirmed from context. `priority` must be one of `unbreak`, `triage`, `high`, `normal`, `low`, `wish`; PHIDs must use the full `PHID-XXXX-...` form.

3. **Payload-Bound Confirmation Gate**:
   - Show the user the exact `Title`, `Description`, and metadata fields.
   - `phab_create_task` is two-phase. The first call (without `confirm_token`) creates nothing: it returns `{preview: true, task, duplicateFound, duplicate, confirmToken, message}`, where `confirmToken` is bound to that exact payload and works only once. Tokens live in the MCP server process, so a server restart invalidates them (re-preview).
   - Show that preview to the user. **Never make the second call without explicit user confirmation.** If the user edits the title or description, make a new first call and confirm the new preview again (the old token does not cover the changed payload).

4. **Create Task & Local Context File**:
   - Call `phab_create_task` again with the same payload and the `confirm_token` to create the task (it checks for exact open-title duplicates by default).
   - If the preview reports `duplicateFound` with `confirmToken: null`, reuse the existing task; only re-preview with `allow_duplicate: true` if the user explicitly wants a second task.
   - If the call times out or errors ambiguously, check `phab_search_tasks` before retrying; never auto-retry blindly.
   - Report the created `T<num>` ID and URL, and offer to write or update `ticket-T<num>.md` locally (keeping it gitignored) so `/xtack-god-mode T<num>` can proceed immediately.
