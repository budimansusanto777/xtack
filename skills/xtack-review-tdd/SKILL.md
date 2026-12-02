---
name: xtack-review-tdd
description: Reviews a Technical Design Document (TDD) in English using the architect role to check system boundaries, failure modes, scalability, backward compatibility, and simpler alternatives. Use when evaluating a design doc or RFC (e.g., /xtack-review-tdd path/to/doc.md or T12345).
---

# xtack-review-tdd

Audit a Technical Design Document (TDD) thoroughly in English before implementation begins.

## Steps

1. **Load the TDD**:
   - Read the target markdown/text file, pasted content, or Phabricator task (`phab_get_task`) referenced by the user.
   - Inspect referenced codebase modules so the review reflects real system behavior rather than guesses.
2. **Delegate to `architect` (Mode B: TDD Review)** (`agents/architect.md` + `personas/architect.md`):
   - Keep this phase strictly **read-only**.
   - Evaluate: system boundaries, data model and migrations, failure modes and retries/idempotency, scalability and load bottlenecks, backward compatibility, security/validation at trust boundaries, observability, and **simpler alternatives**.
3. **Deliver Structured Review**:
   - **Verdict**: Approve / Approve with Conditions / Needs Revision.
   - **Blocking Risks**
   - **Architecture & Boundaries**
   - **Simpler Alternatives**
   - **Open Questions**
