#!/usr/bin/env bash
# install.sh — CashClaw Metal Kit installer (issue #88).
#
# Idempotent, local-only:
#   1. Provisions ~/.local/share/cashclaw-metal (0700) with a .metadata_never_index guard.
#   2. Symlinks ~/.local/bin/cashclaw-metal -> scripts/cashclaw-metal/cashclaw-metal.mjs.
#   3. Marks runtime scripts executable.
#
# Does NOT install npm packages, does NOT touch Cloudflare, does NOT install launchd
# plists (Phase 3 ships com.cashclaw.metal.plist.tmpl separately).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
DATA_HOME="${CASHCLAW_DATA_HOME:-"${HOME}/.local/share/cashclaw-metal"}"
BIN_DIR="${CASHCLAW_BIN_DIR:-"${HOME}/.local/bin"}"

echo "[cashclaw-metal] repo:    ${REPO_ROOT}"
echo "[cashclaw-metal] data:    ${DATA_HOME}"
echo "[cashclaw-metal] bin dir: ${BIN_DIR}"

mkdir -p "${DATA_HOME}" "${DATA_HOME}/state" "${DATA_HOME}/claude-config" "${DATA_HOME}/desk-workspace"
chmod 700 "${DATA_HOME}"
touch "${DATA_HOME}/.metadata_never_index" 2>/dev/null || true

chmod +x "${SCRIPT_DIR}"/*.mjs "${SCRIPT_DIR}"/*.ts 2>/dev/null || true

mkdir -p "${BIN_DIR}"
LINK="${BIN_DIR}/cashclaw-metal"
if [[ -L "${LINK}" || -e "${LINK}" ]]; then
  rm -f "${LINK}"
fi
ln -s "${SCRIPT_DIR}/cashclaw-metal.mjs" "${LINK}"
echo "[cashclaw-metal] linked:  ${LINK} -> ${SCRIPT_DIR}/cashclaw-metal.mjs"

# Keep Spotlight from indexing the model/state data home.
if [[ -d "${REPO_ROOT}/.git/info" ]]; then
  grep -qx '.metadata_never_index' "${REPO_ROOT}/.git/info/exclude" 2>/dev/null || \
    echo '.metadata_never_index' >> "${REPO_ROOT}/.git/info/exclude"
fi

echo "[cashclaw-metal] install complete. Next:"
echo "  cashclaw-metal doctor"
echo "  cashclaw-metal d1 migrate"
echo "  cashclaw-metal start"