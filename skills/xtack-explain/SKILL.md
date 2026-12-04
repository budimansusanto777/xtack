---
name: xtack-explain
description: Explains how a subsystem, symbol, or code path works (how) and why it was designed that way (why) using read-only explorer tracing, git history, and optional Phabricator lookup without creating ticket-*.md files. Use when onboarding or answering architecture questions.
---

# xtack-explain

Answer "how does this work?" and "why is it built this way?" directly from verified repository code and history.

## Rules

- Strictly **read-only**: never edit files and never create `ticket-*.md` scratch files unless the user explicitly asks to start implementation.
- State only verified file paths, line numbers, symbol behaviors, git commits, and ticket references actually observed.

## Steps

1. **Locate & Trace (`explorer`)**:
   - Read the target module, entrypoints, callers, data shapes, and surrounding tests.
   - When the question touches intent or past decisions ("why"), inspect `git log -n` / `git blame` for relevant commits and optionally call `phab_get_task` / `phab_get_diff` (or `gh pr view`) if commit messages reference `Txxxx`, `Dxxxx`, or `#N`.
   - For multi-module questions spanning distinct areas, launch 2 parallel `explorer` tracks if needed.

2. **Deliver Clear Explanation**:
   - **How It Works**: step-by-step execution flow with exact `file:line` references.
   - **Why It Is Shaped This Way**: observed constraints, invariants, edge-case guards, or historical context from git/tickets (explicitly separate observed facts from inferred rationale).
   - **Related Tests & Gotchas**: existing test entrypoints and non-obvious traps to watch out for.
