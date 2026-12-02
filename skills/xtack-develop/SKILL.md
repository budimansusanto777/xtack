---
name: xtack-develop
description: Prepares a git feature branch from the updated base branch, reads ticket_<id>.md (including any Implementation Plan), and delegates scoped implementation and tests to the developer role. Use after /xtack-ticket or /xtack-plan (e.g., /xtack-develop T12345 or /xtack-develop T12345 custom-slug).
---

# xtack-develop

Prepare a clean branch for a verified ticket and implement scoped changes and behavior tests via `developer`.

## Steps

1. **Validate Task & Ticket File**:
   - Accept `<task_id>` (`T<num>` or numeric ID), optional custom slug, and optional `--base=<branch>`. Normalize to canonical `T<num>` (ask if missing).
   - Look for `ticket_<Txxxx>.md` (or `ticket-<Txxxx>.md`) in the workspace root.
   - **If no matching ticket file exists, stop immediately** without creating a branch or editing code, and tell the user to run `/xtack-ticket <Txxxx>` first.
   - Read `ticket_<Txxxx>.md`, including `## Open Questions` and `## Implementation Plan` (if present). If unresolved blocking open questions remain, surface them and ask the user before writing code.
2. **Prepare Feature Branch (`git`)**:
   - Check `git status --porcelain`, ignoring untracked `ticket_*.md` and `ticket-*.md` files (never stage or commit scratch ticket files). If any other modified, staged, or untracked files exist, stop and ask the user before switching branches.
   - Check the current branch (`git branch --show-current`). If it already starts with `<Txxxx>-` (e.g., `T12345-...`), continue working on it.
   - Otherwise:
     - Resolve the base branch: use `--base=<branch>` if provided, else detect `origin/HEAD`, falling back to `master` then `main`.
     - Run `git fetch origin <base>` so the new branch starts from current upstream state. If fetch fails (offline or blocked), stop and report rather than branching off a stale local branch.
     - Derive a lowercase kebab-case `feature-name` slug from the optional argument or the ticket title, and create the branch from `origin/<base>`: `git checkout -b <Txxxx>-<feature-name> origin/<base>`.
3. **Implement & Test (`developer` role)**:
   - Delegate to `developer` (`agents/developer.md` + `personas.local/developer.md` or `personas/developer.md`), passing `ticket_<Txxxx>.md` (and its `## Implementation Plan` if present).
   - Write scoped code changes and behavior-focused tests, and run relevant test/lint/build commands (*Prove It Works*).
   - Never run `arc diff` or commit `ticket_*.md`.
4. **Hand Off**:
   - Summarize changes made, exact verification output, and any open risks, and suggest running `/xtack-review` before `/xtack-ship`.
