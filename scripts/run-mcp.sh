#!/usr/bin/env bash
set -euo pipefail

PKG="${1:-}"
if [[ "$PKG" != "phabricator" && "$PKG" != "grafana" && "$PKG" != "gcp" ]]; then
  echo "Usage: run-mcp.sh <phabricator|grafana|gcp>" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  for candidate in /opt/homebrew/bin /usr/local/bin "${HOME}/.nvm/versions/node"/*/bin; do
    if [[ -x "${candidate}/node" ]]; then
      export PATH="${candidate}:${PATH}"
      break
    fi
  done
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node not found in PATH. Install Node.js 24+ first." >&2
  exit 1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PKG_DIR="${ROOT_DIR}/mcp/${PKG}"
ENTRY="${PKG_DIR}/dist/src/index.js"

if [[ ! -f "$ENTRY" ]]; then
  # Redirect build output to stderr so stdout remains clean for MCP JSON-RPC.
  if [[ ! -d "${PKG_DIR}/node_modules" ]]; then
    npm --prefix "$PKG_DIR" install --no-audit --no-fund >&2
  fi
  npm --prefix "$PKG_DIR" run build >&2
fi

exec node "$ENTRY"
