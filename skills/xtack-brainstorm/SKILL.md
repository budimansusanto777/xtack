---
name: xtack-brainstorm
description: Stress-tests a rough idea, feature proposal, or problem statement in English using the anti-sycophancy challenger role before designing or coding. Use when brainstorming and wanting honest pushback.
---

# xtack-brainstorm

Pressure-test an idea with `challenger` before locking in a design or ticket.

## Steps

1. **Adopt `challenger` Contract**: delegate to or apply `agents/challenger.md` with `personas.local/challenger.md` (or `personas/challenger.md`).
2. **Ground in Reality (Read-Only)**:
   - If the idea touches the current repository or a Phabricator task, quickly check relevant files or `phab_get_task` so pushback is grounded in actual constraints rather than generic theory.
3. **Challenge Without Flattery**:
   - State the strongest counter-case, hidden assumptions, failure modes, and 1-2 simpler or opposite alternatives.
   - Ask sharp probing questions to drive clarity.
   - Continue sparring across turns until the user decides to converge; only then offer `/xtack-plan` or `/xtack-ticket`.
