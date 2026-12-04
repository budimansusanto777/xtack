# Playbook: Refactor

Use for structural cleanup, deduplication, or simplification without changing intended external behavior.

## Steps

1. **Map Callers & Baseline (`CONTEXT_LOADING`, `explorer`)**:
   - Inspect target files, all upstream/downstream callers, and existing tests.
   - Write or update `ticket-<id-or-slug>.md` with scope boundaries, behavior invariants, baseline test command results, and `## Progress`.

2. **Plan Boundaries (`PLANNING`, `architect`, skip if single-module and straightforward)**:
   - Define **Goal & Non-Goals** and verify the refactor removes complexity rather than adding speculative abstractions.
   - Re-assess Risk (refactoring auth, concurrency, schema, or public API contracts escalates to `High-Risk`).

3. **Subtract-Before-You-Add Implementation (`IMPLEMENTING`, single `developer`)**:
   - Run branch preflight and prepare `T<num>-<slug>` or `refactor/<slug>` (never `git reset --hard` or `git clean`).
   - Delete dead code, unused options, and duplicated blocks first; consolidate into shared helpers only where repetition is real.
   - Preserve error handling, validation at trust boundaries, and existing comments explaining *why*.
   - Run behavior tests and build/lint checks; update `## Progress`.

4. **Fresh-Context Verification Loop (`VERIFYING`, `verifier`, max 3 rounds)**:
   - Verify behavior invariance, clean diff hygiene, and zero unintended contract breaks.
   - Trigger `challenger` + `verifier` if High-Risk.

5. **Ship (`AWAITING_CONFIRMATION` -> `SHIPPED`, `playbooks/ship.md`)**:
   - Execute `playbooks/ship.md`.
