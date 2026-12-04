# Playbook: Adversarial Interrogation

Use for high-risk code diffs, architecture plans, or `--deep` verification checks to break fragile assumptions before shipping.

## Mode A: Design or Plan Interrogation

1. Invoke `challenger` (read-only) against the plan, TDD, or `ticket-*.md` plus referenced source files.
2. Target worst-case failure scenarios, concurrency/race conditions, trust-boundary gaps, irreversible migrations, and over-engineering.
3. Return only concrete failure modes with traced code paths or explicit missing-spec gaps.

## Mode B: Code Diff Interrogation (`challenger` + `verifier`)

1. **Generate Attack Hypotheses (`challenger`, read-only)**:
   - Inspect `git diff`, modified modules, callers, and `ticket-*.md` without editing files.
   - Produce a focused list of concrete ways the diff could fail (edge cases, null/empty inputs, race conditions, trust boundaries, backward compatibility, contract drift, silent fallbacks).
2. **Prove or Reject Against Reality (`verifier`, Read + Run)**:
   - Receive `challenger`'s attack hypotheses alongside `ticket-*.md`, `git diff`, and source files.
   - Test each hypothesis by tracing callers or running targeted checks/tests.
   - Discard unproven speculation; retain only **Verified Findings** (`Blocker` vs `Minor`) backed by exact `file:line` evidence or failing test/command output.
3. **Feed Into Verification Result**:
   - Any confirmed `Blocker` blocks `READY_TO_SHIP` and enters the `developer` <-> `verifier` retry loop (respecting the 3-round hard cap).
