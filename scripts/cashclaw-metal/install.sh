#!/usr/bin/env bash
# install.sh — CashClaw Metal Kit immutable release installer (QuantKit parity).
#
# Idempotent, local-only:
#   1. Provisions ${CASHCLAW_DATA_HOME} (0700) with .metadata_never_index guard,
#      releases/, state/, claude-config/, desk-workspace/.
#   2. Creates an immutable release snapshot under:
#        ${CASHCLAW_DATA_HOME}/releases/<version>-<short-sha>/
#      containing scripts/cashclaw-metal/ (including solana-desk-py/) and
#      kits/cashclaw/ (excluding .git, node_modules, __pycache__, .pytest_cache,
#      *.pyc, .venv).
#   3. Atomically updates symlink:
#        ${CASHCLAW_DATA_HOME}/current -> releases/<version>-<short-sha>
#   4. Points ${CASHCLAW_BIN_DIR}/cashclaw-metal to:
#        ${CASHCLAW_DATA_HOME}/current/scripts/cashclaw-metal/cashclaw-metal.mjs
#
# Does NOT install npm packages, does NOT touch Cloudflare, does NOT load launchd
# plists (`cashclaw-metal setup` installs and loads com.cashclaw.metal.plist).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
DATA_HOME="${CASHCLAW_DATA_HOME:-"${HOME}/.local/share/cashclaw-metal"}"
BIN_DIR="${CASHCLAW_BIN_DIR:-"${HOME}/.local/bin"}"

VERSION="0.1.0"
if [[ -f "${REPO_ROOT}/kits/cashclaw/kit.yaml" ]]; then
  PARSED_VER="$(sed -n 's/^version:[[:space:]]*"\{0,1\}\([^"[:space:]]*\)"\{0,1\}.*/\1/p' "${REPO_ROOT}/kits/cashclaw/kit.yaml" | head -n 1)"
  if [[ -n "${PARSED_VER}" ]]; then
    VERSION="${PARSED_VER}"
  fi
fi

SHORT_SHA="$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || echo "dev")"
RELEASE_ID="${CASHCLAW_RELEASE_ID:-"${VERSION}-${SHORT_SHA}"}"
if [[ ! "${RELEASE_ID}" =~ ^[A-Za-z0-9._-]+$ || "${RELEASE_ID}" == "." || "${RELEASE_ID}" == ".." ]]; then
  echo "[cashclaw-metal] invalid RELEASE_ID: ${RELEASE_ID}" >&2
  exit 1
fi
RELEASES_DIR="${DATA_HOME}/releases"
RELEASE_DIR="${RELEASES_DIR}/${RELEASE_ID}"
if [[ -e "${RELEASE_DIR}" ]]; then
  RELEASE_ID="${RELEASE_ID}-${EPOCHSECONDS:-$(date +%s)}-$$"
  RELEASE_DIR="${RELEASES_DIR}/${RELEASE_ID}"
fi

echo "[cashclaw-metal] repo:    ${REPO_ROOT}"
echo "[cashclaw-metal] data:    ${DATA_HOME}"
echo "[cashclaw-metal] release: ${RELEASE_ID}"
echo "[cashclaw-metal] bin dir: ${BIN_DIR}"

mkdir -p "${DATA_HOME}" "${RELEASES_DIR}" "${DATA_HOME}/state" "${DATA_HOME}/claude-config" "${DATA_HOME}/desk-workspace"
chmod 700 "${DATA_HOME}"
touch "${DATA_HOME}/.metadata_never_index" 2>/dev/null || true

STAGE_DIR="${RELEASES_DIR}/.staging-${RELEASE_ID}-$$"
rm -rf "${STAGE_DIR}"
mkdir -p "${STAGE_DIR}"
trap 'rm -rf "${STAGE_DIR}" "${DATA_HOME}/current.tmp.$$" 2>/dev/null || true' EXIT

TAR_TARGETS=("scripts/cashclaw-metal")
if [[ -d "${REPO_ROOT}/kits/cashclaw" ]]; then
  TAR_TARGETS+=("kits/cashclaw")
fi

tar \
  --exclude='.git' \
  --exclude='node_modules' \
  --exclude='__pycache__' \
  --exclude='.pytest_cache' \
  --exclude='*.pyc' \
  --exclude='.venv' \
  -cf - -C "${REPO_ROOT}" "${TAR_TARGETS[@]}" | tar -xf - -C "${STAGE_DIR}"

chmod +x "${STAGE_DIR}/scripts/cashclaw-metal"/*.mjs "${STAGE_DIR}/scripts/cashclaw-metal"/*.ts "${STAGE_DIR}/scripts/cashclaw-metal/install.sh" 2>/dev/null || true
chmod +x "${STAGE_DIR}/scripts/cashclaw-metal/hud"/*.sh 2>/dev/null || true

INSTALLED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
cat > "${STAGE_DIR}/RELEASE_META.json" <<EOF
{
  "releaseId": "${RELEASE_ID}",
  "version": "${VERSION}",
  "sha": "${SHORT_SHA}",
  "installedAt": "${INSTALLED_AT}"
}
EOF

mv "${STAGE_DIR}" "${RELEASE_DIR}"

# Atomically flip ${DATA_HOME}/current -> releases/${RELEASE_ID}
TMP_LINK="${DATA_HOME}/current.tmp.$$"
ln -s "releases/${RELEASE_ID}" "${TMP_LINK}"
if [[ "$(uname -s)" == "Darwin" ]]; then
  mv -hf "${TMP_LINK}" "${DATA_HOME}/current"
else
  mv -Tf "${TMP_LINK}" "${DATA_HOME}/current"
fi

CURRENT_ENTRY="${DATA_HOME}/current/scripts/cashclaw-metal/cashclaw-metal.mjs"
mkdir -p "${BIN_DIR}"
LINK="${BIN_DIR}/cashclaw-metal"
ln -sfn "${CURRENT_ENTRY}" "${LINK}"

echo "[cashclaw-metal] current: ${DATA_HOME}/current -> releases/${RELEASE_ID}"
echo "[cashclaw-metal] linked:  ${LINK} -> ${CURRENT_ENTRY}"

# Keep Spotlight from indexing the model/state data home.
if [[ -d "${REPO_ROOT}/.git/info" ]]; then
  grep -qx '.metadata_never_index' "${REPO_ROOT}/.git/info/exclude" 2>/dev/null || \
    echo '.metadata_never_index' >> "${REPO_ROOT}/.git/info/exclude"
fi

echo "[cashclaw-metal] install complete. Next:"
echo "  cashclaw-metal setup"
echo "  cashclaw-metal doctor"
echo "  cashclaw-metal seed-bots --profile=A"
echo "  cashclaw-metal start"
