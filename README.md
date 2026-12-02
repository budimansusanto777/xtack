# xtack

`xtack` is a minimal, verification-driven engineering workflow plugin for **Antigravity** and **Claude Code**, inspired by `pstack` and tailored for Phabricator (`arc diff`) and self-hosted Grafana.

## Workflow

0. **`/xtack-chief`** *(unsure where to start)*: let `chief` pick and coordinate the right specialist role(s), or **`/xtack-brainstorm`** to stress-test an idea with `challenger` before committing.
1. **`/xtack-ticket T12345`**: fetch the Phabricator task, scan affected files/callers via `explorer`, and generate `ticket_T12345.md`.
2. **`/xtack-investigate`** *(for bugs/incidents)*: diagnose root cause from Grafana signals and code traces via `investigator`.
3. **`/xtack-plan`** *(for non-trivial changes)*: design a scoped implementation plan via `architect` (or review a design doc with `/xtack-review-tdd`).
4. **`/xtack-develop T12345`**: verify `ticket_T12345.md` exists, fetch base branch (`master`/`main`), create `<TASK_ID>-<feature-name>` branch, and implement code + behavior tests via `developer`.
5. **`/xtack-review`**: audit your own `git diff` in a fresh context and run real tests/lint/build via `verifier`.
6. **`/xtack-ship`**: pass the `verifier` gate, draft `Summary` and `Test Plan`, and run `arc diff` after explicit confirmation.
7. **`/xtack-review-pr D12345`**: review a teammate's Differential via `reviewer` (all levels by default, or filter with `--level=high,medium`) and save structured findings for inline Phabricator posting via the Workbench UI.

Runtime rules in `rules/AGENTS.md` enforce engineering writing and comment hygiene across all roles and deliverables.

## Roles & Swappable Personas

Each role in `agents/<role>.md` has a strict, non-overlapping scope. Its communication style lives separately in `personas/<role>.md`, and can be overridden locally without modifying tracked files by creating `personas.local/<role>.md` (gitignored).

| Role | Scope | Access |
| :--- | :--- | :--- |
| `chief` | Classify requests and delegate to the right specialist roles | Orchestrator |
| `challenger` | Anti-sycophancy brainstorming to challenge assumptions before design | Read-only |
| `explorer` | Map tickets, affected files, callers, and test commands | Read-only |
| `investigator` | Trace bugs/incidents across Grafana, tickets, and code | Read-only |
| `architect` | Plan designs (`/xtack-plan`) and review Technical Design Documents (`/xtack-review-tdd`) | Read-only |
| `developer` | Implement scoped changes and behavior tests | Read + Write + Run |
| `verifier` | Fresh-context audit of own diff + run verification gates | Read + Run (no prod edits) |
| `reviewer` | Peer-review others' Phabricator Differentials (`Dxxxx`) | Read-only |

## Skills Reference

| Skill | Purpose |
| :--- | :--- |
| `/xtack-chief <request>` | Auto-select and coordinate the right specialist role(s) |
| `/xtack-brainstorm <idea>` | Stress-test an idea or problem framing with `challenger` |
| `/xtack-ticket <Txxxx>` | Fetch Phabricator task + explore codebase → `ticket_<id>.md` |
| `/xtack-investigate <symptom\|Txxxx>` | Root-cause analysis separating observed evidence from hypotheses |
| `/xtack-plan [ticket_<id>.md]` | Scoped design and verifiable implementation steps (saved into `ticket_<id>.md` if present) |
| `/xtack-develop <Txxxx>` | Prepare `<TASK_ID>-<feature-name>` branch from base branch + implement & test via `developer` |
| `/xtack-review-tdd <path\|Txxxx>` | Technical Design Document review (risks, boundaries, simpler options) |
| `/xtack-review` | Fresh-context verification of your own `git diff` |
| `/xtack-review-pr <Dxxxx>` | Peer review comments (`High`, `Medium`, `Low`; optional `--level=...`) saved for UI inline posting |
| `/xtack-deslop [path]` | Strip AI-slop code comments (without changing logic) and clean engineering prose |
| `/xtack-ship` | Final verification gate + drafted description + confirmed `arc diff` |

## Setup

### 1. Build the MCP Servers

Requires Node.js 24+ (or 20+ with global `fetch`):

```bash
cd mcp/phabricator && npm install && npm run build
cd ../grafana && npm install && npm run build
```

#### Phabricator Authentication

`xtack-phabricator` resolves credentials automatically in this order:

1. `PHABRICATOR_URL` + `PHABRICATOR_TOKEN` environment variables.
2. `~/.arcrc` (created by `arc install-certificate`). If multiple hosts exist in `~/.arcrc`, set `PHABRICATOR_URL` to select the target instance.

If Phabricator sits behind mTLS, `xtack-phabricator` automatically loads `https.user-cert` and `https.user-key` from `~/.arcrc` (or `PHABRICATOR_CERT_PATH` / `PHABRICATOR_KEY_PATH` / `PHABRICATOR_CA_PATH`) and reloads updated certs on disk rotation.

Tools exposed (strictly read-only): `phab_get_task`, `phab_search_tasks`, `phab_get_diff`.

#### Grafana Authentication (mTLS with Auto-Reload)

`xtack-grafana` supports Grafana 7.5+ using Viewer-safe endpoints (`/api/frontend/settings`) and mTLS client certificates (or `GRAFANA_TOKEN`):

- `GRAFANA_URL`: base Grafana URL (e.g., `https://grafana.internal.example.com`)
- `GRAFANA_CERT_PATH`: path to client certificate PEM (or cert+chain PEM)
- `GRAFANA_KEY_PATH`: path to client private key
- `GRAFANA_CA_PATH` *(optional)*: custom CA PEM path
- `GRAFANA_TOKEN` *(optional)*: bearer token if your Grafana instance requires one in addition to or instead of mTLS
- `GRAFANA_ORG` *(optional)*: default organization name or numeric org ID (sent statelessly via `X-Grafana-Org-Id`); every `grafana_*` query tool also accepts an `org` parameter per call

When `GRAFANA_CERT_PATH` or `GRAFANA_KEY_PATH` changes on disk (for example after rotating short-lived 12-hour certs), `xtack-grafana` detects the `mtime` update, destroys the previous TLS agent, and reloads the new certificate automatically without restarting the MCP server.

Tools exposed (strictly read-only): `grafana_list_orgs`, `grafana_search_dashboards`, `grafana_get_dashboard`, `grafana_list_alerts`, `grafana_list_datasources`, `grafana_query_prometheus`, `grafana_query_loki`.

### 2. Install in Antigravity or Claude Code

This repository uses a single-source layout valid on both platforms.

#### Antigravity (Recommended: Install Script)

Run the helper script from the repository root:

```bash
./scripts/install-antigravity.sh
```

It builds both MCP servers, symlinks the plugin files into `~/.gemini/config/plugins/xtack/`, and generates your local `mcp_config.json` (outside the git repo) with absolute paths. For non-interactive setup:

```bash
GRAFANA_URL="https://grafana.internal.example.com" \
GRAFANA_CERT_PATH="/path/to/client.pem" \
GRAFANA_KEY_PATH="/path/to/client.key" \
./scripts/install-antigravity.sh --non-interactive
```

#### Antigravity (Manual Setup)

1. Link the plugin files into `~/.gemini/config/plugins/xtack/`:

```bash
mkdir -p ~/.gemini/config/plugins/xtack
for item in plugin.json agents personas rules skills mcp README.md; do
  ln -sfn "/absolute/path/to/xtack/$item" ~/.gemini/config/plugins/xtack/"$item"
done
```

2. Create `~/.gemini/config/plugins/xtack/mcp_config.json` using absolute paths (run `which node` to get your exact binary path, especially with `nvm`):

```json
{
  "mcpServers": {
    "xtack-phabricator": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/xtack/mcp/phabricator/dist/src/index.js"]
    },
    "xtack-grafana": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/xtack/mcp/grafana/dist/src/index.js"],
      "env": {
        "GRAFANA_URL": "https://grafana.internal.example.com",
        "GRAFANA_CERT_PATH": "/absolute/path/to/client.pem",
        "GRAFANA_KEY_PATH": "/absolute/path/to/client.key"
      }
    }
  }
}
```

#### Claude Code

Add your Grafana variables to `~/.zshrc` or `~/.bashrc` so Claude Code inherits them when spawning `.mcp.json` servers:

```bash
export GRAFANA_URL="https://grafana.internal.example.com"
export GRAFANA_CERT_PATH="/absolute/path/to/client.pem"
export GRAFANA_KEY_PATH="/absolute/path/to/client.key"
# Optional:
# export GRAFANA_ORG="my-org"
```

Then install via Claude Code's `/plugin` marketplace (first MCP startup automatically installs and builds `dist/` if missing):

```text
/plugin marketplace add budimansusanto777/xtack
/plugin install xtack@xtack
```

Or run directly from a local clone without installing:

```bash
claude --plugin-dir /absolute/path/to/xtack
```

### 3. Local Workbench UI

Launch the local web workbench (zero extra dependencies, runs on `http://127.0.0.1:4317`) to inspect Grafana cert expiry, configure local `mcp_config.json`, edit `personas.local/<role>.md` overrides, browse local `ticket_*.md` files and Grafana orgs, and select/post PR review inline comments directly to Phabricator:

```bash
./scripts/ui.sh
```

Set `XTACK_UI_PORT` to use a different port (`XTACK_UI_PORT=4500 ./scripts/ui.sh`).

## Running Tests

```bash
cd mcp/phabricator && npm run build && npm test
cd ../grafana && npm run build && npm test
cd ../.. && node --test ui/test/server.test.mjs
```
