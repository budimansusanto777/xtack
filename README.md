# xtack

`xtack` is a verification-driven engineering workflow plugin for **Antigravity** and **Claude Code** that helps engineers manage AI workflows, playbooks, incident investigation, and production observability around Phabricator (`arc diff`), GitHub PRs (`gh`), self-hosted Grafana, and Google Cloud / BigQuery (`gcloud` ADC).

It combines:
- **8 non-redundant agent roles** (`agents/*.md`) with swappable personal personas (`personas.local/*.md`, gitignored).
- **10 `/xtack-*` workflow skills** covering end-to-end delivery (`/xtack-god-mode`), root-cause investigation, post-deployment Grafana analysis (`/xtack-post-deploy`), peer PR reviews, TDD reviews, isolated fresh-context verification, and confirmation-gated shipping.
- **3 lean TypeScript MCP servers** built on Node.js built-ins:
  - `xtack-phabricator`: read Phabricator tasks/diffs and create Maniphest tasks after confirmation.
  - `xtack-grafana`: strictly read-only Prometheus, Loki, alerts, and dashboards with auto-reloading mTLS certificates.
  - `xtack-gcp`: strictly read-only Cloud Logging (PII/secret-redacted), Cloud Monitoring/PromQL, Cloud SQL metadata, and BigQuery queries gated by dry-run byte checks.
- **Local Workbench UI** (`./scripts/ui.sh`): browser dashboard for integration health, 1-click Antigravity install/sync, Agent Chat (multi-repo checklist + Hybrid routing), Tickets, Post-Deploy Analysis (with saved service profiles), PR Reviews, Workspace memory, and Roles & Personas.

## Workflow

1. **`/xtack-god-mode`** *(primary orchestrator)*: pass a Phabricator ticket (`T12345`), GitHub issue (`#42`), symptom/log (`org=payments since=2h`), TDD path, brainstorm prompt, or ad-hoc task. `chief` selects a modular playbook (`feature`, `bug-fix`, `refactor`, `brainstorm`, `review-tdd`, `interrogate`, `address-review`, `ship`), tracks progress in a local gitignored `ticket-*.md` file, coordinates specialist roles, enforces up to 3 verification rounds, and stops at confirmation gates before external writes.
2. **`/xtack-investigate`**: diagnose bugs, regressions, or incidents from freeform symptom descriptions, pasted logs, `ticket-*.md`, or `Txxxx` across Grafana, GCP, Phabricator, and source traces.
3. **`/xtack-post-deploy`**: compare `old` vs `new` production versions over a recent window (15m or 30m) using Grafana MCP to detect new errors, latency (p50/p95/p99), RPS, 5xx rate, and DB lock regressions.
4. **`/xtack-explain`**: read-only *how* and *why* codebase + `git log`/Phabricator explanation without creating `ticket-*.md`.
5. **`/xtack-review-pr`**: peer-review someone else's Phabricator Differential (`Dxxxx`) or GitHub PR (`#123`, `owner/repo#123`, URL), scaled automatically by diff complexity/risk and saved locally for Workbench UI draft or publish posting.
6. **`/xtack-verify`**: fresh-context audit of your local git diff against `ticket-*.md` (Phabricator or GitHub branch), with automatic adversarial `challenger` pairing on High-Risk diffs or `--deep`.
7. **`/xtack-ship`**: final `verifier` gate, English PR/Diff description draft, explicit confirmation, and `arc diff` or `gh pr create`.
8. **`/xtack-create-ticket`**: turn prompt context, `/xtack-investigate` findings, or `ticket-*.md` into a Phabricator Maniphest task via two-phase `phab_create_task` (preview + `confirm_token`, then create) after explicit confirmation.
9. **Shortcut Utilities**: `/xtack-review-tdd <path|Txxxx>` (`architect` + `challenger` TDD/RFC audit) and `/xtack-deslop [path]` (strip AI-slop comments without changing code, and clean prose).

Runtime rules in `rules/AGENTS.md` enforce plain English writing, comment hygiene, single-writer state tracking in gitignored `ticket-*.md` / `ticket_*.md`, BigQuery scan cost confirmation, and payload-bound confirmation gates before external writes (`phab_create_task`, `arc diff`, `gh pr create`, `git push`).

## Roles & Swappable Personas

Each role in `agents/<role>.md` has a strict, non-overlapping scope. Communication style lives separately in `personas/<role>.md` (`Voice` = perspective/archetype, `Style` = delivery format, `Priority` = decision tiebreaker), and can be customized locally without modifying tracked files by adding `personas.local/<role>.md` (gitignored). Persona paths are relative to the xtack plugin root (`${CLAUDE_PLUGIN_ROOT}` in Claude Code; `$XTACK_INSTALL_DIR`, default `~/.gemini/config/plugins/xtack`, in Antigravity), not the workspace you are editing.

In Claude Code, the non-editing roles (`investigator`, `architect`, `challenger`, `reviewer`, `verifier`) declare `disallowedTools: Edit, Write, NotebookEdit` in their frontmatter so the boundary is enforced, not only described. `explorer` keeps write access because it writes `ticket-*.md`.

| Role | Scope | Access |
| :--- | :--- | :--- |
| `chief` | Classify requests, track `ticket-*.md` state, and coordinate playbooks/stages | Orchestrator |
| `challenger` | Anti-sycophancy brainstorming and adversarial interrogation (`interrogate`) | Read-only |
| `explorer` | Map `ticket-*.md` context (Phabricator, GitHub issue, or prompt) and answer `/xtack-explain` | Read-only on code (writes `ticket-*.md` only) |
| `investigator` | Trace bugs/incidents across Grafana, GCP, Phabricator, logs, and code (*Explain the Number*) | Read-only |
| `architect` | Plan scoped implementations (*Subtract Before You Add*) and review Technical Design Documents | Read-only |
| `developer` | Single-agent scoped implementation, Reproduce-First bug tests, and behavior tests | Read + Write + Run |
| `verifier` | Fresh-context audit of own diff + real verification gates (*Prove It Works*) | Read + Run (no prod edits) |
| `reviewer` | Peer-review others' Phabricator Differentials (`Dxxxx`) and GitHub PRs | Read-only |

## Skills Reference

| Skill | Purpose | Usage & Example |
| :--- | :--- | :--- |
| `/xtack-god-mode` | Front-door orchestrator (`chief`) running modular playbooks in `skills/xtack-god-mode/playbooks/` | `/xtack-god-mode <request \| Txxxx \| #N>` (e.g. `/xtack-god-mode T12345`) |
| `/xtack-investigate` | Root-cause analysis across Grafana, GCP, Phabricator, logs, `ticket-*.md`, and code | `/xtack-investigate <symptom \| Txxxx \| ticket.md> [org=] [since=]` (e.g. `/xtack-investigate checkout 500 org=payments since=2h`) |
| `/xtack-post-deploy` | Compare `old` vs `new` production versions over 15m/30m via Grafana MCP (new errors, latency, RPS, 5xx, DB locks) | `/xtack-post-deploy service=<name> old=<ver> new=<ver> [window=30m] [env=prod] [org=] [query=]` (e.g. `/xtack-post-deploy service=orders-api old=v2.4.18 new=v2.4.19 window=30m env=prod`) |
| `/xtack-explain` | Read-only *how* and *why* codebase + `git log`/Phabricator explanation (no `ticket-*.md` created) | `/xtack-explain <file, symbol, or question>` (e.g. `/xtack-explain how Grafana mTLS reload works`) |
| `/xtack-review-pr` | Peer review findings (`high`, `medium`, `low`) saved locally for Workbench UI posting | `/xtack-review-pr <Dxxxx \| owner/repo#N \| URL> [--level=high,medium,low]` (e.g. `/xtack-review-pr D182539`) |
| `/xtack-review-tdd` | Shortcut for TDD/RFC review (`architect` Mode B + adversarial `challenger`) | `/xtack-review-tdd <path/to/doc.md \| Txxxx>` (e.g. `/xtack-review-tdd docs/rfc-billing.md`) |
| `/xtack-verify` | Fresh-context verification of your own `git diff` (Phabricator or GitHub) with 3-round bounded loop | `/xtack-verify [--deep]` (e.g. `/xtack-verify --deep`) |
| `/xtack-ship` | Final verification gate + drafted description + confirmed `arc diff` or `gh pr create` | `/xtack-ship` |
| `/xtack-create-ticket` | Draft and confirm a Phabricator Maniphest task (`phab_create_task`) from prompt, investigation, or `ticket-*.md` | `/xtack-create-ticket <context \| ticket-*.md>` (e.g. `/xtack-create-ticket ticket-webhook-timeout.md`) |
| `/xtack-deslop` | Strip AI-slop code comments (without changing logic) and clean engineering prose | `/xtack-deslop [path]` (e.g. `/xtack-deslop ui/js/chat.js`) |

## Installation & Setup

### Prerequisites

- **Node.js 24+** (`npm` included)
- Optional integrations depending on your workflow:
  - **Phabricator**: `arc` CLI configured (`~/.arcrc`), or `PHABRICATOR_URL` + `PHABRICATOR_TOKEN`
  - **GitHub**: `gh` CLI installed and authenticated (`gh auth login`)
  - **Grafana**: Grafana URL + mTLS client cert/key PEM paths (or bearer token)
  - **GCP & BigQuery**: `gcloud auth application-default login` or `GOOGLE_APPLICATION_CREDENTIALS` service account JSON

### 1. Build the MCP Servers

```bash
cd mcp/phabricator && npm install && npm run build
cd ../grafana && npm install && npm run build
cd ../gcp && npm install && npm run build
```

*(Note: `./scripts/install-antigravity.sh`, Workbench UI `Run Install & Build`, and Claude Code's `scripts/run-mcp.sh` can also run `npm install && npm run build` automatically.)*

#### Phabricator Authentication

`xtack-phabricator` resolves credentials automatically in this order:

1. `PHABRICATOR_URL` + `PHABRICATOR_TOKEN` environment variables.
2. `~/.arcrc` (created by `arc install-certificate`). If multiple hosts exist in `~/.arcrc`, set `PHABRICATOR_URL` to select the target instance.

The Phabricator URL must use `https://`. `http://` URLs and scheme-less `~/.arcrc` hosts are rejected.

If Phabricator sits behind mTLS, `xtack-phabricator` loads `https.user-cert` and `https.user-key` from `~/.arcrc` (or `PHABRICATOR_CERT_PATH` / `PHABRICATOR_KEY_PATH` / `PHABRICATOR_CA_PATH`) and reloads rotated certs on disk automatically.

Tools exposed: `phab_get_task`, `phab_search_tasks`, `phab_get_diff` (read-only), and `phab_create_task` (two-phase). The first call (no `confirm_token`) never writes: it returns `{preview, task, duplicateFound, duplicate, confirmToken, message}`. If an open task with the same title exists and `allow_duplicate` is false, `confirmToken` is `null`. A second call with the identical payload plus `confirm_token` creates the task via `maniphest.edit`. Each token is single-use and held per MCP server process, so a restart invalidates it. Changing the payload, or retrying after a used token, requires a new preview and token. `phab_get_diff` caps `rawDiff` at 200,000 characters and reports `rawDiffTruncated` / `rawDiffOriginalLength` when it cuts.

#### GitHub Integration (Optional, via `gh` CLI)

If you use GitHub PRs or issues, install `gh` and authenticate once (`gh auth login`). `xtack` discovers `gh` from `PATH` automatically.

#### Grafana Authentication (mTLS with Auto-Reload)

`xtack-grafana` supports Grafana 7.5+ using Viewer-safe endpoints (`/api/frontend/settings`) and mTLS client certificates (or `GRAFANA_TOKEN`):

- `GRAFANA_URL`: base Grafana URL (e.g., `https://grafana.internal.example.com`)
- `GRAFANA_CERT_PATH`: path to client certificate PEM (or cert+chain PEM)
- `GRAFANA_KEY_PATH`: path to client private key
- `GRAFANA_CA_PATH` *(optional)*: custom CA PEM path
- `GRAFANA_TOKEN` *(optional)*: bearer token if your Grafana instance requires one in addition to or instead of mTLS
- `GRAFANA_ORG` *(optional)*: default organization name or numeric org ID (sent statelessly via `X-Grafana-Org-Id`); every `grafana_*` query tool also accepts an `org` parameter per call

When `GRAFANA_CERT_PATH` or `GRAFANA_KEY_PATH` changes on disk (for example after rotating short-lived 12-hour certs), `xtack-grafana` detects the `mtime` update, destroys the previous TLS agent, and reloads the new certificate automatically without restarting the MCP server.

Tools exposed (strictly read-only): `grafana_list_orgs`, `grafana_search_dashboards`, `grafana_get_dashboard`, `grafana_list_alerts`, `grafana_list_datasources`, `grafana_query_prometheus`, `grafana_query_loki`. An explicit `datasource_id` must point to a datasource of the matching type (Prometheus for `grafana_query_prometheus`, Loki for `grafana_query_loki`).

#### GCP & BigQuery Authentication (ADC)

`xtack-gcp` is strictly read-only and authenticates without embedded OAuth client secrets using Google Application Default Credentials (ADC):

1. User credentials in `~/.config/gcloud/application_default_credentials.json` (created once via `gcloud auth application-default login`).
2. Service Account JSON via `GOOGLE_APPLICATION_CREDENTIALS` (signed locally with RS256 JWT).

Optional environment variables:

- `GOOGLE_CLOUD_PROJECT`: default GCP project ID for BigQuery datasets and queries
- `BQ_CONFIRM_BYTES`: scan confirmation threshold in bytes (defaults to 20 GiB; `bq_query` always runs `dryRun` first, blocks DDL/write DML, sends `maximumBytesBilled`, and caps results at 1000 rows)

Tools exposed (strictly read-only): `bq_list_datasets`, `bq_list_tables`, `bq_get_table`, `bq_dry_run`, `bq_query`, `gcp_list_projects`, `gcp_fetch_logs` (PII/secret-redacted), `gcp_fetch_metrics`, `gcp_query_promql`, `gcp_list_cloudsql`, `gcp_list_pubsub` (topic and subscription settings only; push endpoints, identities, labels, and filters are omitted).

### 2. Install in Antigravity or Claude Code

This repository uses a single-source layout valid on both platforms.

#### Antigravity (Recommended: Install Script)

Run the installer from the repository root:

```bash
./scripts/install-antigravity.sh
```

By default this builds all 3 MCP packages (`phabricator`, `grafana`, `gcp`), symlinks `plugin.json`, `agents`, `personas`, `personas.local`, `rules`, `skills`, `mcp`, `ui`, and `README.md` into `~/.gemini/config/plugins/xtack/` (override target with `XTACK_INSTALL_DIR`), and writes `~/.gemini/config/plugins/xtack/mcp_config.json` with your exact Node binary path (file mode `0600`, since it can hold `GRAFANA_TOKEN`) while preserving any existing Grafana or GCP env settings. The installer refuses to run if the target resolves to the repository itself, or if a target item already exists as a real directory instead of a symlink. The interactive `GRAFANA_TOKEN` prompt does not echo input.

Useful flags:
- `--skip-build`: re-sync plugin symlinks and `mcp_config.json` without running `npm run build`
- `--non-interactive`: skip the interactive Grafana prompt and read values from env vars (`GRAFANA_URL`, `GRAFANA_CERT_PATH`, `GRAFANA_KEY_PATH`, `GRAFANA_CA_PATH`, `GRAFANA_TOKEN`, `GRAFANA_ORG`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_APPLICATION_CREDENTIALS`, `BQ_CONFIRM_BYTES`):

```bash
GRAFANA_URL="https://grafana.internal.example.com" \
GRAFANA_CERT_PATH="/path/to/client.pem" \
GRAFANA_KEY_PATH="/path/to/client.key" \
./scripts/install-antigravity.sh --non-interactive
```

You can also trigger build/sync from the **Local Workbench UI** (`Setup & Health` -> `Run Install & Build` or `Sync Config Only`).

#### Antigravity (Manual Setup)

1. Link the plugin files into `~/.gemini/config/plugins/xtack/`:

```bash
mkdir -p ~/.gemini/config/plugins/xtack
mkdir -p /absolute/path/to/xtack/personas.local
for item in plugin.json agents personas personas.local rules skills mcp ui README.md; do
  ln -sfn "/absolute/path/to/xtack/$item" ~/.gemini/config/plugins/xtack/"$item"
done
```

2. Create `~/.gemini/config/plugins/xtack/mcp_config.json` using absolute paths (run `which node` to get your exact Node binary path, especially with `nvm`):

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
    },
    "xtack-gcp": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/xtack/mcp/gcp/dist/src/index.js"]
    }
  }
}
```

#### Claude Code

Add your Grafana (and optional GCP) variables to `~/.zshrc` or `~/.bashrc` so Claude Code inherits them when `.mcp.json` spawns `scripts/run-mcp.sh`:

```bash
export GRAFANA_URL="https://grafana.internal.example.com"
export GRAFANA_CERT_PATH="/absolute/path/to/client.pem"
export GRAFANA_KEY_PATH="/absolute/path/to/client.key"
# Optional:
# export GRAFANA_ORG="my-org"
# export GOOGLE_CLOUD_PROJECT="my-gcp-project"
```

Then install via Claude Code's `/plugin` marketplace. `scripts/run-mcp.sh` installs dependencies and builds `dist/` automatically when it is missing or older than any file under `src/`, and it requires Node.js 24+ (it falls back to the highest installed `~/.nvm` version when `node` in `PATH` is older):

```text
/plugin marketplace add budimansusanto777/xtack
/plugin install xtack@xtack
```

Or run directly from a local clone without installing:

```bash
claude --plugin-dir /absolute/path/to/xtack
```

The plugin ships a `SessionStart` hook (`hooks/hooks.json`) that prints `rules/AGENTS.md`, so the xtack runtime rules load into every Claude Code session.

### 3. Local Workbench UI

Launch the local web workbench (zero extra dependencies, runs on `http://127.0.0.1:4317`):

```bash
./scripts/ui.sh
```

Set `XTACK_UI_PORT` to use a different port (`XTACK_UI_PORT=4500 ./scripts/ui.sh`).

What the Workbench views provide:
- **Setup & Health**: live status for Grafana mTLS + cert expiry, Phabricator `~/.arcrc`, GitHub CLI (`gh auth status`), GCP ADC credentials, and Antigravity plugin links/builds/`mcp_config.json`, plus live connection tests (`Test Grafana`, `Test Phabricator`, `Test GitHub`, `Test GCP`), 1-click plugin sync, local Grafana config editor, and Claude Code shell exports.
- **Agent Chat**: run `/xtack-god-mode` turns through `agy` (Antigravity), `claude`, or `hybrid` presets from the browser, with a multi-select **Projects** checklist (including an **All** checkbox), collapsible sidebars, streamed output, tool activity, file attachments, and a permission bridge (see below).
- **Tickets**: scan and inspect local gitignored `ticket-*.md` / `ticket_*.md` files across the configured Projects Root, view progress and chat summaries, and jump straight into Agent Chat for a ticket.
- **Post-Deploy**: compare `old` vs `new` production releases via Grafana MCP with collapsible parameters, **Saved Service Profiles** (auto-saved per service+env), optional Loki selector/query input, preset selection, live Investigator tool progress, and a **Continue in Agent Chat** handoff.
- **Kube Event Timeline** (Observability): an on-demand view of what happened to pods in the last 1, 6, or 24 hours (restarts with their last termination reason and exit code, crash loops and image errors, evictions, failed and unschedulable pods, plus optional deploy and autoscaler context) for the namespaces in Edit Scope, with a kind filter, an environment and org picker, and search. Environments are not built in: they come from rules in Edit Scope (`name: namespace regex`, one per line, first match wins, the rest are "other"), stored as `observabilityScope.environments` in `settings.local.json`. The defaults cover the common `-prod`/`-stg`/`-sandbox`/`-dev` suffixes; replace them to match your naming, or clear them to turn environments off. Service Health uses the same rules when its HTTP metrics are tied to rows by an environment label. It reads kube-state-metrics through Grafana with 8 PromQL queries per org by default, shows the saved copy with its age, refreshes the same filters at most once a minute, and links each row to Grafana Explore and Loki logs.
- **HPA at max** (Observability rules): the core sweep also flags HorizontalPodAutoscalers that sit at `maxReplicas` while their metrics still want more pods (`kube_horizontalpodautoscaler_status_condition{condition="ScalingLimited"}` true, kube-state-metrics v2). HPAs pinned with `minReplicas == maxReplicas` are skipped. The rule fires after two sweeps in a row, so a short spike that touches the max does not alert.
- **Chronic, flapping, and deploy context** (Observability rules): a rule firing for 24 hours without a break is tagged chronic and sorts after new problems. A rule that started firing 3 times within 24 hours is tagged flapping and no longer triggers AI investigations until it settles. When a Kubernetes-scoped rule is firing or warming, the sweep runs one extra query for new Deployment ReplicaSets in those namespaces (`kube_replicaset_created`, last 6h). A rollout of the rule's workload (same name, or `<service>-...`) from 2 hours before it fired is shown on the rule and added to its investigation prompt; sweeps with no active rules skip the query.
- **Missing and partial data** (Observability): a query that fails, or that Thanos answers with a partial-response warning (a store did not answer), no longer reads as healthy. Rules read from it keep their last state and counters, tagged "no data" or "partial"; a rule with no earlier state shows NO DATA. Service Health shows NO DATA for a picked service that matches no series (often a wrong name) and "partial" when some of its queries failed. The Core sweep also counts pods per scoped namespace (`kube_pod_info`) and names namespaces with none, and the Kube Event Timeline warns when its rows come from a partial response.
- **Service Health HTTP metrics** (Observability): RPS, 4xx/5xx rates, and p95/p99 latency come from a mapping in Edit Scope, stored as `observabilityScope.httpMetrics`: the requests counter and its status label (a code such as `503` or a class such as `5`), the latency histogram (`_bucket`, milliseconds or seconds), the label holding the service (matched against container names), how traffic is tied to namespace rows (an environment label using the Environments names, a namespace label, or nothing, which only works when the service runs in one namespace), and optional extra matchers. Presets fill in Envoy with relabeled `service`/`environment` labels (the default, matching earlier releases) and Istio; leave a metric empty to skip that signal.
- **Pub/Sub inventory** (Observability): every topic in every GCP project in the Observability scope, with its subscriptions and their settings (Pull/Push, ack deadline, retention, ordering, exactly-once, expiration, dead-letter topic) and backlog (newest undelivered count and oldest unacked age from Cloud Monitoring, high at 1,000+ and very high at 10,000+ messages). It reads Google only on Refresh (at most once a minute; 4 calls per project plus paging), keeps each project's last good copy when a read fails, and explains each failure with the role or step that fixes it. Needs `roles/pubsub.viewer` and `roles/monitoring.viewer` on each project.
- **PR Reviews**: review saved findings from `/xtack-review-pr` (Phabricator `Dxxxx` or GitHub PR), filter by severity, edit coordinates or comments, delete finished local review JSON files, save drafts privately, or publish publicly.
- **Workspace**: clickable `/xtack-*` skill commands with descriptions, syntax, and examples, workspace `MEMORY.md` viewer/editor/compactor, Projects Root selector, and Grafana Multi-Org alerts/dashboard inspector.
- **Roles & Personas**: view read-only `agents/<role>.md` contracts and manage gitignored `personas.local/<role>.md` overrides.
- **AI Presets & Role Routing**: pick or edit the model used for each role per engine (`agy`, `claude`, or `hybrid`) and default diff review mode (`summary` or `full`).

All Workbench state lives under the install directory (`$XTACK_INSTALL_DIR`, default `~/.gemini/config/plugins/xtack`), never in your repositories:

| Path | Contents |
| :--- | :--- |
| `settings.local.json` | Workbench settings, including `projectsRootPath` and `postDeployProfiles` |
| `presets.local.json` | Your custom AI presets |
| `watch-state.local.json` | Observability rule states and the last Core and Service Health sweep results |
| `kube-timeline.local.json` | Saved Kube Event Timeline snapshots (newest 10 filter sets) |
| `pubsub-inventory.local.json` | Saved Pub/Sub inventory (topics, subscription settings, and backlog counts per scoped project) |
| `chat-sessions/<id>.json` | Agent Chat session history |
| `chat-attachments/<session-id>/` | Uploaded chat attachments |
| `chat-context/<session-id>/context.md` | Shared context file for the session's turns, assistant reports, and tool results |
| `memory/<workspace-key>/` | Workspace memory (`MEMORY.md`, `entries/`, `workspace.json`) |
| `reviews/<reviewKey>.json` | Saved `/xtack-review-pr` findings |

#### Agent Chat

Each turn enters through `chief` (`/xtack-god-mode`), which routes to specialist roles. Choose one or more workspace repositories via the **Projects** checklist (or select **All**), a preset (`agy`, `claude`, or `hybrid`), and a mode (`plan`, `accept-edits`, `auto`, `manual`). When multiple repositories are checked, all selected paths are passed via `--add-dir` (and scoped write permissions for `agy`). Under a `hybrid` preset, MCP-heavy turns (Phabricator, Grafana, GCP/BigQuery) run on `agy` while coding/orchestration turns run on `claude` with a headless `agy` MCP bridge. The `agy` engine always runs in `auto` because its print mode has no interactive permission hook. A session resumes the same CLI conversation until you change its preset or workspace scope, which starts a fresh context.

- **Attachments**: uploaded files are stored under `chat-attachments/<session-id>/` with sanitized names. The directory is passed to the CLI with `--add-dir`, and the prompt lists the attached paths so the agent can read them.
- **Session context file**: before each turn, the Workbench writes `chat-context/<session-id>/context.md` with the session's earlier turns, assistant reports, and tool results (capped, newest kept). The file is passed with `--add-dir`, and the prompt points `chief` at it. `chief` tells read-only roles and the hybrid `agy` bridge to read it first, forwards only verified facts to `developer`, and never gives it to `verifier`. This keeps context across engine switches, model changes, and subagents. Deleting or pruning the session removes the file.
- **Permission bridge**: with the `claude` engine in any mode other than `auto`, the Workbench runs `claude --permission-prompt-tool stdio`. Each tool permission request appears in the chat, and your Allow or Deny answer is written back to the CLI. Nothing is approved automatically.

#### Presets (`presets.local.json`)

A preset maps each of the 8 roles to a model for `agy`, `claude`, or `hybrid` (per-role engine routing), plus `diffMode` (`summary` or `full` for `/xtack-review-pr`). Built-in presets cannot be changed; custom presets are saved to `presets.local.json` in the install directory. Roles without a model fall back to the preset's `chief` model. For `claude` and `hybrid` presets, Agent Chat passes the role models to `claude --agents` and tells `chief` to pass the matching `model` when it delegates, but only for models the Agent tool accepts (`sonnet`, `opus`, `haiku`, `fable`). For other roles, including agy roles in a hybrid preset, `chief` omits `model` and the `--agents` value applies.

#### Workspace Memory (`MEMORY.md`)

Each workspace folder gets its own memory directory, `memory/<workspace-key>/`, under the install directory. It holds a shared `MEMORY.md` (sections: decisions, in-flight, recaps) and per-session notes in `entries/<session-id>.md`. Shared writes go through a lock, so parallel sessions never overwrite each other. Agent Chat adds the current memory to the first prompt of a session as read-only context, and saves a session note after each successful turn. The **Workspace** view shows, edits, and compacts `MEMORY.md`.

Agents and scripts use the CLI (paths relative to the plugin root):

```bash
node ui/memory.mjs show --workspace /path/to/repo
node ui/memory.mjs note --workspace /path/to/repo --session <id> --title "Short title" --text "What changed and why"
node ui/memory.mjs append --workspace /path/to/repo --section decisions --text "One-line decision"
node ui/memory.mjs compact --workspace /path/to/repo
```

`--section` accepts `decisions`, `in-flight`, or `recaps`. `--workspace` defaults to the current directory. The CLI honors `XTACK_INSTALL_DIR`.

#### Projects Root

Set one projects root folder in the Workbench (saved as `projectsRootPath` in `settings.local.json`, or provided through `XTACK_PROJECTS_ROOT`). The Workbench scans it to list workspaces for Agent Chat and the ticket viewer. On macOS you can pick the folder with a native dialog.

#### Local API Security

The Workbench binds to `127.0.0.1` and only accepts requests whose `Host` header is a localhost name. Every non-GET `/api/*` call must send the header `X-Xtack-Csrf: 1`, so other websites open in your browser cannot drive the API. Scripts calling the API directly must add that header.

## Running Tests

```bash
cd mcp/phabricator && npm run build && npm test
cd ../grafana && npm run build && npm test
cd ../gcp && npm run build && npm test
cd ../.. && node --test ui/test/server.test.mjs
node mcp/gcp/node_modules/typescript/bin/tsc -p ui/jsconfig.json  # UI type check (JSDoc + @ts-check, no deps)
```

## License

MIT License (see [LICENSE](LICENSE)).
