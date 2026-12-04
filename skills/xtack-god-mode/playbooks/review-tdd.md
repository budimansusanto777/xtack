# Playbook: TDD and Design Review

Use when evaluating a Technical Design Document (TDD), RFC, or design proposal (`path/to/doc.md`, pasted text, or `Txxxx`).

## Steps

1. **Ground in Codebase (`explorer`, read-only)**:
   - Read the target document or fetch `Txxxx` (`phab_get_task`).
   - Inspect referenced modules, callers, and existing schemas in the repository so evaluation reflects current system reality.

2. **Parallel Architecture + Adversarial Review (read-only)**:
   - Launch two independent tracks concurrently:
     - **Track 1 (`architect`, Mode B)**: audit system boundaries, data model and migrations, failure modes/idempotency, scalability, backward compatibility, trust-boundary security, observability, and simpler alternatives.
     - **Track 2 (`challenger`)**: stress-test core premises, unstated operational assumptions, worst-case failure scenarios, and whether a non-code or minimal alternative solves the real problem.

3. **Synthesize Review**:
   - Merge into one plain-English report without duplicating points:
     - **Verdict**: Approve / Approve with Conditions / Needs Revision.
     - **Blocking Risks**
     - **Architecture & Boundaries**
     - **Simpler Alternatives**
     - **Open Questions**
