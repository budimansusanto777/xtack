---
name: xtack-review-tdd
description: Shortcut alias to audit a Technical Design Document (TDD) or RFC in English using the architect (Mode B) and challenger roles via the review-tdd playbook. Use when evaluating a design doc or task (e.g., /xtack-review-tdd path/to/doc.md or T12345).
---

# xtack-review-tdd

Shortcut to run `/xtack-god-mode`'s `review-tdd` playbook (`architect` Mode B + adversarial `challenger`) directly on a Technical Design Document or task.

## Steps

1. **Follow `playbooks/review-tdd.md`** (in `skills/xtack-god-mode/playbooks/review-tdd.md`):
   - Ground the TDD/RFC or `phab_get_task` (`Txxxx`) in actual codebase modules (`explorer`).
   - Run `architect` (Mode B: boundaries, migrations, failure modes, scalability, compatibility, simpler alternatives) alongside `challenger` (stress-testing premises and worst-case assumptions) in parallel, strictly **read-only**.
2. **Deliver Structured Review**:
   - **Verdict**: Approve / Approve with Conditions / Needs Revision.
   - **Blocking Risks**
   - **Architecture & Boundaries**
   - **Simpler Alternatives**
   - **Open Questions**
