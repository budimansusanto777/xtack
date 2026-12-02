#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PORT="${XTACK_UI_PORT:-4317}"

echo "Starting xtack workbench on http://127.0.0.1:${PORT}"
exec node "${REPO_DIR}/ui/server.mjs"
