# Playbook: Brainstorm

Use when an idea, feature proposal, or problem framing needs honest stress-testing before committing to a ticket, design doc, or code.

## Steps

1. **Ground in Reality (`challenger`, read-only)**:
   - Inspect relevant codebase files or `phab_get_task` / `gh issue view` if referenced so pushback reflects real system constraints.
   - Do not create `ticket-*.md` or modify files during sparring.

2. **Anti-Sycophancy Sparring (`challenger`)**:
   - Follow `agents/challenger.md`: no hollow praise, state the core thesis and weakest assumption, give 2-4 concrete counter-arguments, propose 1-2 simpler or opposite alternatives (including doing nothing or deleting something), and ask 2-4 sharp probing questions.
   - Continue sparring across turns until the user decides to converge.

3. **Converge & Hand Off**:
   - When the user locks direction, offer the concrete next stage inside `/xtack-god-mode` or standalone skills:
     - Create a Phabricator task first -> `/xtack-create-ticket`.
     - Implement directly (writing `ticket-<slug>.md` first) -> transition to `playbooks/feature.md` or `playbooks/refactor.md`.
     - Audit a formal design document -> transition to `playbooks/review-tdd.md`.
