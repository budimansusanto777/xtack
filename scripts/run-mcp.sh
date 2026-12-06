#!/usr/bin/env bash
set -euo pipefail

PKG="${1:-}"
if [[ "$PKG" != "phabricator" && "$PKG" != "grafana" && "$PKG" != "gcp" ]]; then
  echo "Usage: run-mcp.sh <phabricator|grafana|gcp>" >&2
  exit 1
fi

node_major() { "${1:-node}" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

if ! command -v node >/dev/null 2>&1 || (( $(node_major) < 24 )); then
  # Highest nvm version first (sort -V), then common system locations.
  nvm_bins="$(ls -d "${HOME}/.nvm/versions/node"/*/bin 2>/dev/null | sort -rV || true)"
  for candidate in $nvm_bins /opt/homebrew/bin /usr/local/bin; do
    if [[ -x "${candidate}/node" ]] && (( $(node_major "${candidate}/node") >= 24 )); then
      export PATH="${candidate}:${PATH}"
      break
    fi
  done
fi

if ! command -v node >/dev/null 2>&1 || (( $(node_major) < 24 )); then
  echo "Error: Node.js 24+ not found in PATH (found: $(node -v 2>/dev/null || echo none))." >&2
  exit 1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PKG_DIR="${ROOT_DIR}/mcp/${PKG}"
ENTRY="${PKG_DIR}/dist/src/index.js"

if [[ ! -f "$ENTRY" ]] || find "${PKG_DIR}/src" -newer "$ENTRY" -print -quit | grep -q .; then
  # Redirect build output to stderr so stdout remains clean for MCP JSON-RPC.
  if [[ ! -d "${PKG_DIR}/node_modules" ]]; then
    npm --prefix "$PKG_DIR" install --no-audit --no-fund >&2
  fi
  npm --prefix "$PKG_DIR" run build >&2
fi

exec node "$ENTRY"
