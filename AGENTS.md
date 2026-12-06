# xtack

`xtack` is a minimal, verification-driven engineering workflow plugin for **Antigravity** and **Claude Code**, inspired by `pstack` and built around Phabricator (`arc diff`), GitHub PRs (`gh`), and self-hosted Grafana.

## Repository Conventions

- **Single source of truth**: `skills/`, `agents/`, `personas/`, and `mcp/` are shared directly by both Antigravity and Claude Code without duplicate files or copy/sync scripts.
- **English codebase**: write all source code, skills, agent contracts, personas, and documentation in English.
- **Zero unnecessary dependencies**: `mcp/phabricator`, `mcp/grafana`, and `mcp/gcp` use Node 24 built-ins (`fetch`, `node:https`, `node:crypto`, `node:test`, `node:assert/strict`) alongside `@modelcontextprotocol/sdk` and `zod`.
- **Verify before finishing**: run `npm run build && npm test` inside `mcp/phabricator/`, `mcp/grafana/`, and `mcp/gcp/` after code changes.

## Non-Redundant Roles (8 Roles)

Each role has a strict, non-overlapping boundary defined in `agents/<role>.md`:

| Role | Responsibility | Access | Primary Entry Points |
| :--- | :--- | :--- | :--- |
| `chief` | Classify requests, track `ticket-*.md` state, choose playbooks/stages, and coordinate specialist roles | Orchestrator (delegates only) | `/xtack-god-mode` |
| `challenger` | Anti-sycophancy brainstorming and adversarial interrogation (`interrogate`) | Read-only (codebase + Phabricator/GitHub context) | `/xtack-god-mode` (`brainstorm`, `interrogate`), `/xtack-review-tdd`, `/xtack-verify` |
| `explorer` | Map `ticket-*.md` context (Phabricator, GitHub issue, or prompt) and answer *how*/*why* questions | Read-only on code (writes `ticket-*.md` only) | `/xtack-explain`, `/xtack-create-ticket`, `/xtack-god-mode` |
| `investigator` | Diagnose bugs/incidents from Grafana signals, Phabricator, direct context, and code traces | Read-only (codebase + Grafana MCP + Phabricator MCP) | `/xtack-investigate`, `/xtack-god-mode` |
| `architect` | Design scoped implementation plans (*Subtract Before You Add*) and review TDDs | Read-only (codebase + docs + Phabricator/GitHub) | `/xtack-review-tdd`, `/xtack-god-mode` |
| `developer` | Single-agent scoped implementation, Reproduce-First bug tests, and behavior tests | Read + Write + Run commands | `/xtack-god-mode` |
| `verifier` | Fresh-context audit of own `git diff` vs `ticket-*.md`; run real checks (*Prove It Works*) | Read + Run test/lint/build (never edits prod code) | `/xtack-verify`, `/xtack-ship`, `/xtack-god-mode` |
| `reviewer` | Review others' Phabricator Differentials (`Dxxxx`) and GitHub PRs with grounded comments | Read-only (Phabricator MCP + `gh` + codebase) | `/xtack-review-pr` |

## Persona System

Role contracts (`agents/<role>.md`) define **what** a role does, its allowed tools, and output structure. Personas (`personas/<role>.md`) define **how** it communicates (tone, strictness, perspective).

- Default personas live in `personas/<role>.md`.
- Personal overrides go in `personas.local/<role>.md` (gitignored).
- Before acting in a role, always check `personas.local/<role>.md` first and fall back to `personas/<role>.md`. Both paths are relative to the xtack plugin root (`${CLAUDE_PLUGIN_ROOT}` in Claude Code; `$XTACK_INSTALL_DIR`, default `~/.gemini/config/plugins/xtack`, in Antigravity).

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
├── hooks/hooks.json          # Claude Code SessionStart hook that loads rules/AGENTS.md
├── agents/                   # 8 shared role contracts
├── personas/                 # 8 swappable default personas
├── skills/                   # 9 shared /xtack-* workflow skills + /xtack-god-mode playbooks/
├── scripts/
│   ├── install-antigravity.sh # Symlink + local mcp_config.json installer for Antigravity
│   ├── run-mcp.sh            # Auto-building MCP stdio launcher for Claude Code
│   └── ui.sh                 # Launcher for the local workbench Web UI
├── ui/                       # Local Node 24 Web UI (Setup, Agent Chat, Presets, Roles/Personas, Workspace, PR Reviews)
│                             #   server.mjs = HTTP entry, routes/ = API route groups, lib/ = shared server helpers,
│                             #   js/ = browser ES modules, chat.mjs = CLI chat bridge, memory.mjs = workspace memory store + CLI
└── mcp/
    ├── phabricator/          # Lean TypeScript Phabricator MCP (read tools + confirmation-gated phab_create_task)
    ├── grafana/              # Lean read-only TypeScript Grafana MCP server (auto-reloading mTLS)
    └── gcp/                  # Lean read-only TypeScript GCP & BigQuery MCP server (ADC auth + dry-run/cost gate)
```

## Adding Components

- **New skill**: add `skills/xtack-<name>/SKILL.md` with third-person `name` and `description` frontmatter.
- **New role**: add `agents/<role>.md` and `personas/<role>.md`, ensure zero overlap with existing roles, and document it in `AGENTS.md` and `README.md`. Read-only roles must declare `disallowedTools: Edit, Write, NotebookEdit` in frontmatter so Claude Code enforces the boundary.
- **New hook**: add it to `hooks/hooks.json` (auto-loaded by Claude Code from the plugin root) and reference plugin files through `${CLAUDE_PLUGIN_ROOT}`.
- **New MCP tool**: keep Grafana and GCP/BigQuery strictly read-only, and keep Phabricator read-only except confirmation-gated write tools (`phab_create_task`, two-phase: preview + `confirm_token`, then create); validate inputs with `zod`, never leak tokens, and add unit tests in `test/`.

## Verification

Run inside each MCP package (`mcp/phabricator/`, `mcp/grafana/`, and `mcp/gcp/`) and the UI test suite:

```bash
cd mcp/phabricator && npm run build && npm test
cd ../grafana && npm run build && npm test
cd ../gcp && npm run build && npm test
cd ../.. && node --test ui/test/server.test.mjs
node mcp/gcp/node_modules/typescript/bin/tsc -p ui/jsconfig.json  # UI type check (JSDoc + @ts-check, no deps)
```
