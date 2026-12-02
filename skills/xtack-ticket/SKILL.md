---
name: xtack-ticket
description: Fetches a Phabricator Maniphest task via MCP, explores the affected codebase using the explorer role, and writes a structured English context file ticket_<id>.md before implementation. Use when starting work on a Phabricator ticket (e.g., /xtack-ticket T12345).
---

# xtack-ticket

Prepare a complete, verified starting context (`ticket_<Txxxx>.md`) in English for a Phabricator task.

## Steps

1. **Normalize the Ticket ID**: extract the numeric ID and canonical form `T<num>` (e.g., `T12345`). If no ticket ID was provided, ask the user for it.
2. **Fetch Task Context from Phabricator**:
   - Call `phab_get_task` with the ticket ID.
   - If the task mentions related parent/child tasks or blocking tickets, fetch them too if needed for clarity.
3. **Explore Codebase (`explorer` role)**:
   - Delegate read-only codebase discovery to the `explorer` role (or apply `agents/explorer.md` + `personas/explorer.md`), passing the task title, description, and comments.
   - Identify affected files, callers, existing patterns/helpers, and test/lint/build commands.
4. **Write `ticket_<Txxxx>.md`** in the workspace root (in English) with these sections:
   - `# <Txxxx>: <Title>`
   - `## Summary` (goal in your own words + Phabricator link/status/priority)
   - `## Acceptance Criteria` (checklist of concrete expected behaviors)
   - `## Affected Files & Callers` (paths, symbols, and existing helpers to reuse)
   - `## Open Questions` (any ambiguities or missing details from the ticket)
   - `## Verification Plan` (exact commands or manual checks that prove the work)
5. **Confirm Next Step**: summarize key findings and open questions for the user, and offer to proceed with `/xtack-investigate`, `/xtack-plan`, or implementation via `developer`.
