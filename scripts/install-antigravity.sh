#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
INSTALL_DIR="${XTACK_INSTALL_DIR:-${HOME}/.gemini/config/plugins/xtack}"

SKIP_BUILD=0
NON_INTERACTIVE=0

for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    --non-interactive) NON_INTERACTIVE=1 ;;
    -h|--help)
      cat <<'EOF'
Usage: ./scripts/install-antigravity.sh [--skip-build] [--non-interactive]

Installs xtack into Antigravity (~/.gemini/config/plugins/xtack by default)
by symlinking plugin files and generating a local mcp_config.json.

Environment overrides:
  XTACK_INSTALL_DIR   Target plugin directory
  GRAFANA_URL         Grafana base URL (e.g. https://grafana.internal.example.com)
  GRAFANA_CERT_PATH   Client certificate PEM path for mTLS
  GRAFANA_KEY_PATH    Client private key path for mTLS
  GRAFANA_CA_PATH     Optional custom CA PEM path
  GRAFANA_TOKEN       Optional bearer token
  GRAFANA_ORG         Optional default Grafana org name or numeric ID
  GOOGLE_CLOUD_PROJECT Optional default GCP project ID for xtack-gcp
  GOOGLE_APPLICATION_CREDENTIALS Optional service account JSON path
  BQ_CONFIRM_BYTES    Optional BigQuery scan gate in bytes (default 20 GiB)
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "Error: node was not found in PATH. Install Node.js 24+ first." >&2
  exit 1
fi

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  for pkg in phabricator grafana gcp; do
    pkg_dir="${REPO_DIR}/mcp/${pkg}"
    if [[ ! -d "${pkg_dir}/node_modules" ]]; then
      npm --prefix "$pkg_dir" ci --no-audit --no-fund
    fi
    npm --prefix "$pkg_dir" run build
  done
fi

mkdir -p "$INSTALL_DIR"
if [[ "$(cd "$INSTALL_DIR" && pwd -P)" == "$(cd "$REPO_DIR" && pwd -P)" ]]; then
  echo "Error: install directory resolves to the repository itself (${REPO_DIR}). Set XTACK_INSTALL_DIR elsewhere." >&2
  exit 1
fi
# personas.local/ is gitignored in the repo; create it so the link resolves once overrides are added.
mkdir -p "${REPO_DIR}/personas.local"
for item in plugin.json agents personas personas.local rules skills mcp ui README.md; do
  dst="${INSTALL_DIR}/${item}"
  # ln -sfn into a real directory would nest the link inside it instead of replacing it.
  if [[ -d "$dst" && ! -L "$dst" ]]; then
    echo "Error: ${dst} is a real directory, not a symlink. Move or remove it, then rerun." >&2
    exit 1
  fi
  ln -sfn "${REPO_DIR}/${item}" "$dst"
done

if [[ "$NON_INTERACTIVE" -eq 0 && -t 0 && -z "${GRAFANA_URL:-}" ]]; then
  echo "Optional Grafana MCP setup (press Enter at GRAFANA_URL to skip):"
  read -r -p "GRAFANA_URL: " GRAFANA_URL
  if [[ -n "$GRAFANA_URL" ]]; then
    read -r -p "GRAFANA_CERT_PATH (leave empty if using token only): " GRAFANA_CERT_PATH
    if [[ -n "$GRAFANA_CERT_PATH" ]]; then
      read -r -p "GRAFANA_KEY_PATH: " GRAFANA_KEY_PATH
      read -r -p "GRAFANA_CA_PATH (optional): " GRAFANA_CA_PATH
    fi
    read -rs -p "GRAFANA_TOKEN (optional, hidden): " GRAFANA_TOKEN
    echo
    read -r -p "GRAFANA_ORG (optional default org name or ID): " GRAFANA_ORG
  fi
fi

export REPO_DIR NODE_BIN INSTALL_DIR
"$NODE_BIN" -e '
const fs = require("node:fs");
const path = require("node:path");

const repoDir = process.env.REPO_DIR;
const nodeBin = process.env.NODE_BIN;
const installDir = process.env.INSTALL_DIR;

const configPath = path.join(installDir, "mcp_config.json");
let existing = {};
try {
  if (fs.existsSync(configPath)) {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (parsed && typeof parsed === "object") existing = parsed;
  }
} catch {
  // Replace malformed config on sync rather than aborting.
}
const existingServers =
  existing.mcpServers && typeof existing.mcpServers === "object"
    ? existing.mcpServers
    : {};

const grafanaEnv = {
  ...(existingServers["xtack-grafana"]?.env || {}),
};
for (const key of [
  "GRAFANA_URL",
  "GRAFANA_CERT_PATH",
  "GRAFANA_KEY_PATH",
  "GRAFANA_CA_PATH",
  "GRAFANA_TOKEN",
  "GRAFANA_ORG",
]) {
  const val = (process.env[key] || "").trim();
  if (val) grafanaEnv[key] = val;
}

const grafanaServer = {
  command: nodeBin,
  args: [path.join(repoDir, "mcp/grafana/dist/src/index.js")],
};
if (Object.keys(grafanaEnv).length > 0) {
  grafanaServer.env = grafanaEnv;
}

const gcpEnv = {
  ...(existingServers["xtack-gcp"]?.env || {}),
};
for (const key of [
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "BQ_CONFIRM_BYTES",
]) {
  const val = (process.env[key] || "").trim();
  if (val) gcpEnv[key] = val;
}

const gcpServer = {
  command: nodeBin,
  args: [path.join(repoDir, "mcp/gcp/dist/src/index.js")],
};
if (Object.keys(gcpEnv).length > 0) {
  gcpServer.env = gcpEnv;
}

const config = {
  ...existing,
  mcpServers: {
    ...existingServers,
    "xtack-phabricator": {
      command: nodeBin,
      args: [path.join(repoDir, "mcp/phabricator/dist/src/index.js")],
    },
    "xtack-grafana": grafanaServer,
    "xtack-gcp": gcpServer,
  },
};

// Config may hold GRAFANA_TOKEN; mode only applies on create, so chmod existing files too.
fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
fs.chmodSync(configPath, 0o600);
'

echo "Installed xtack to: ${INSTALL_DIR}"
echo "Generated MCP config: ${INSTALL_DIR}/mcp_config.json"
echo "Antigravity loads the plugin automatically on the next turn."
