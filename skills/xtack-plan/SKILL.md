---
name: xtack-plan
description: Produces a scoped, ordered implementation and verification plan in English using the read-only architect role before editing code. Use for non-trivial features, refactors, or after /xtack-ticket.
---

# xtack-plan

Design a clear, scoped solution before touching production files.

## Steps

1. **Load Context**: read `ticket_<id>.md` if present (or ask which task/feature is being planned) plus relevant codebase files identified during exploration.
2. **Delegate to `architect` (Mode A: Implementation Plan)** (`agents/architect.md` + `personas/architect.md`):
   - Keep this phase strictly **read-only**.
   - Define **Goal & Non-Goals**, **Design & Boundaries** (data shapes, interfaces, ownership), **Blast Radius & Compatibility**, and **Ordered Verifiable Steps** with exact verification commands.
   - Reject speculative abstractions, unused config flags, or duplicated helpers.
3. **Save Plan to Ticket File & Surface Decisions**:
   - If a matching `ticket_<id>.md` (or `ticket-<id>.md`) exists in the workspace root, append or update a `## Implementation Plan` section inside it while keeping the file untracked.
   - Highlight any open questions or trade-offs that require user input before moving to `/xtack-develop <Txxxx>` (or delegating directly to `developer`).
