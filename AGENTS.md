# xtack

`xtack` is a minimal, verification-driven engineering workflow plugin for **Antigravity** and **Claude Code**, inspired by `pstack` and built around Phabricator (`arc diff`) and self-hosted Grafana.

## Repository Conventions

- **Single source of truth**: `skills/`, `agents/`, `personas/`, and `mcp/` are shared directly by both Antigravity and Claude Code without duplicate files or copy/sync scripts.
- **English codebase**: write all source code, skills, agent contracts, personas, and documentation in English.
- **Zero unnecessary dependencies**: `mcp/phabricator` and `mcp/grafana` use Node 24 built-ins (`fetch`, `node:https`, `node:crypto`, `node:test`, `node:assert/strict`) alongside `@modelcontextprotocol/sdk` and `zod`.
- **Verify before finishing**: run `npm run build && npm test` inside both `mcp/phabricator/` and `mcp/grafana/` after code changes.

## Non-Redundant Roles (8 Roles)

Each role has a strict, non-overlapping boundary defined in `agents/<role>.md`:

| Role | Responsibility | Access | Primary Entry Points |
| :--- | :--- | :--- | :--- |
| `chief` | Classify requests, choose and delegate to the right specialist roles | Orchestrator (delegates only) | `/xtack-chief` |
| `challenger` | Anti-sycophancy brainstorming partner to stress-test ideas before design/tickets | Read-only (codebase + Phabricator MCP) | `/xtack-brainstorm` |
| `explorer` | Map ticket context, affected files, callers, and test entrypoints | Read-only (codebase + Phabricator MCP) | `/xtack-ticket` |
| `investigator` | Diagnose bugs/incidents from Grafana signals and code traces | Read-only (codebase + Grafana MCP + Phabricator MCP) | `/xtack-investigate` |
| `architect` | Design scoped implementation plans and review Technical Design Documents (TDDs) | Read-only (codebase + docs + Phabricator MCP) | `/xtack-plan`, `/xtack-review-tdd` |
| `developer` | Implement scoped changes and behavior-focused tests | Read + Write + Run commands | `/xtack-develop` |
| `verifier` | Fresh-context audit of own `git diff` vs ticket; run real checks (*Prove It Works*) | Read + Run test/lint/build (never edits prod code) | `/xtack-review`, `/xtack-ship` |
| `reviewer` | Review others' Phabricator Differentials (`Dxxxx`) and draft ready-to-paste comments | Read-only (Phabricator MCP + codebase) | `/xtack-review-pr` |

## Persona System

Role contracts (`agents/<role>.md`) define **what** a role does, its allowed tools, and output structure. Personas (`personas/<role>.md`) define **how** it communicates (tone, strictness, perspective).

- Default personas live in `personas/<role>.md`.
- Personal overrides go in `personas.local/<role>.md` (gitignored).
- Before acting in a role, always check `personas.local/<role>.md` first and fall back to `personas/<role>.md`.

## Repository Layout

```text
xtack/
├── AGENTS.md                 # Repository engineering rules (this file)
├── README.md                 # Setup and usage documentation
├── plugin.json               # Antigravity plugin manifest
├── mcp_config.json           # Antigravity MCP config
├── .claude-plugin/
│   ├── marketplace.json      # Claude Code marketplace catalog
│   └── plugin.json           # Claude Code plugin manifest
├── .mcp.json                 # Claude Code MCP config
├── rules/AGENTS.md           # Always-on runtime plugin rules
├── agents/                   # 8 shared role contracts
├── personas/                 # 8 swappable default personas
├── skills/                   # 11 shared /xtack-* workflow skills (including /xtack-develop and /xtack-deslop)
├── scripts/
│   ├── install-antigravity.sh # Symlink + local mcp_config.json installer for Antigravity
│   ├── run-mcp.sh            # Auto-building MCP stdio launcher for Claude Code
│   └── ui.sh                 # Launcher for the local workbench Web UI
├── ui/                       # Local Node 24 Web UI (Setup & Health, Roles/Personas, Workspace)
└── mcp/
    ├── phabricator/          # Lean read-only TypeScript Phabricator MCP server
    └── grafana/              # Lean read-only TypeScript Grafana MCP server (auto-reloading mTLS)
```

## Adding Components

- **New skill**: add `skills/xtack-<name>/SKILL.md` with third-person `name` and `description` frontmatter.
- **New role**: add `agents/<role>.md` and `personas/<role>.md`, ensure zero overlap with existing roles, and document it in `AGENTS.md` and `README.md`.
- **New MCP tool**: keep Phabricator and Grafana MCPs read-only unless explicitly required; validate inputs with `zod`, never leak tokens, and add unit tests in `test/`.

## Verification

Run inside each MCP package (`mcp/phabricator/` and `mcp/grafana/`) and the UI test suite:

```bash
cd mcp/phabricator && npm run build && npm test
cd ../grafana && npm run build && npm test
cd ../.. && node --test ui/test/server.test.mjs
```
