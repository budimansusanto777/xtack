---
name: xtack-deslop
description: Shortcut utility to strip AI-slop code comments (without changing executable code) and clean AI-shaped prose in engineering documents, PR comments, or ship drafts. Use when manually cleaning existing files or drafts (e.g., /xtack-deslop <path> or /xtack-deslop).
---

# xtack-deslop

Remove AI-generated noise from code comments and engineering prose while keeping all real information and behavior intact. Core hygiene rules also stay enforced continuously via `rules/AGENTS.md` and `verifier`.

## Modes

### 1. Code Comments Mode
**Strict guardrail:** never modify executable code, identifiers, imports, formatting, control flow, or logic. Only edit or remove comments.

- **Remove**:
  - Decorative separators (`// ======`, `/* ---- ROUTES ---- */`) and ALL CAPS section banners.
  - Comments that restate the next line or function/parameter signature without adding new facts.
  - Step-by-step workflow narration (`// Step 1: ...`, `// Step 2: ...`).
  - Empty category labels (`// Main logic`, `// Helper function`) and vague TODOs (`// TODO: Improve this`).
  - Decorative emoji and block end markers (`} // end if`).
- **Tighten**:
  - Condense 3+ line over-explained comment blocks into 1 line (2 max if two distinct facts) in natural sentence case stating only the constraint.
- **Preserve**:
  - Business rules, architectural decisions, security warnings, concurrency notes, protocol traps, workarounds, edge cases, and legal/license notices.

### 2. Engineering Prose Mode (`ticket-*.md`, `ticket_*.md`, TDDs, PR comments, ship drafts, READMEs)
- Replace em dashes (U+2014) with commas, periods, colons, or parentheses.
- Remove decorative emoji, AI buzzwords (`robust`, `seamless`, `comprehensive`, `leverage`, `elevate`, `delve`, `streamline`), and chatbot openers/closers.
- Cut filler phrases (`In order to`, `It is important to note that`, `At its core`, `fundamentally`), formulaic rhythm (`It's not just X, it's Y`, forced rule of three), and mechanical Title Case in bullets.
- Remove unverified claims or invented numbers while preserving every verified technical fact and link.

## Verification

1. For code files, inspect `git diff` to confirm only comments changed and executable code is untouched.
2. Report a concise summary of removed/rewritten comments or prose items.
