#!/usr/bin/env bash
# Safe WeChat Cloud Function deployment wrapper:
#   1. Verifies shared/*.js mirrors via `npm run sync:shared:check`
#   2. Downloads live code to external ../milo-deploy-backup-<DATE>/rollback-<fn>/
#   3. Overlays local code (preserving live node_modules unless --install-deps)
#   4. Prints diff -rq (excluding node_modules)
#   5. Deploys via `tcb fn deploy` and re-downloads live code for byte-for-byte verification
#
# Usage:
#   bash scripts/deploy-tcb-fn.sh <fn-name> [--dry-run] [--install-deps] [--env <envId>]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_ID="${TCB_ENV_ID:-cloud1-xxxxxx}"
DRY_RUN=0
INSTALL_DEPS="false"
FN_NAME=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --install-deps) INSTALL_DEPS="true"; shift ;;
    --env) ENV_ID="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,12p' "$0"
      exit 0
      ;;
    -*) echo "Unknown flag: $1" >&2; exit 2 ;;
    *)
      if [[ -z "$FN_NAME" ]]; then FN_NAME="$1"; shift
      else echo "Unexpected argument: $1" >&2; exit 2; fi
      ;;
  esac
done

[[ -n "$FN_NAME" ]] || { echo "Usage: bash scripts/deploy-tcb-fn.sh <fn-name> [--dry-run] [--install-deps]" >&2; exit 2; }
SRC_DIR="${ROOT}/cloudfunctions/${FN_NAME}"
[[ -d "$SRC_DIR" ]] || { echo "ERROR: function directory not found: $SRC_DIR" >&2; exit 1; }

echo "=== 1. Check shared/*.js mirrors ==="
(cd "$ROOT" && npm run sync:shared:check)

DATE_STR="$(date +%Y-%m-%d)"
STAMP="$(date +%H%M%S)"
BACKUP_BASE="$(cd "${ROOT}/.." && pwd)/milo-deploy-backup-${DATE_STR}"
ROLLBACK_DIR="${BACKUP_BASE}/rollback-${FN_NAME}-${STAMP}"
DEPLOY_DIR="${BACKUP_BASE}/deploy-${FN_NAME}-${STAMP}"
VERIFY_DIR="${BACKUP_BASE}/verify-${FN_NAME}-${STAMP}"

mkdir -p "${ROLLBACK_DIR}/${FN_NAME}" "${DEPLOY_DIR}"

echo "=== 2. Download live snapshot to ${ROLLBACK_DIR}/${FN_NAME} ==="
tcb fn code download "$FN_NAME" "${ROLLBACK_DIR}/${FN_NAME}" -e "$ENV_ID"

cat > "${ROLLBACK_DIR}/cloudbaserc.json" <<EOF
{
  "envId": "${ENV_ID}",
  "functionRoot": ".",
  "functions": [
    {
      "name": "${FN_NAME}"
    }
  ]
}
EOF
cp "${ROLLBACK_DIR}/cloudbaserc.json" "${DEPLOY_DIR}/cloudbaserc.json"
cp -R "${ROLLBACK_DIR}/${FN_NAME}" "${DEPLOY_DIR}/${FN_NAME}"

echo "=== 3. Overlay local source files (excluding node_modules) ==="
rsync -a --exclude 'node_modules' --exclude '.DS_Store' "${SRC_DIR}/" "${DEPLOY_DIR}/${FN_NAME}/"

echo "=== 4. Diff vs live snapshot (excluding node_modules) ==="
diff -rq -x node_modules "${ROLLBACK_DIR}/${FN_NAME}" "${DEPLOY_DIR}/${FN_NAME}" || true

ROLLBACK_CMD="tcb fn deploy ${FN_NAME} --force --install-dependency false --cwd \"${ROLLBACK_DIR}\" -e ${ENV_ID}"
if [[ "$DRY_RUN" -eq 1 ]]; then
  echo ""
  echo "[DRY-RUN] Stopped before deploy. Staged package: ${DEPLOY_DIR}/${FN_NAME}"
  echo "Rollback command (for reference): ${ROLLBACK_CMD}"
  exit 0
fi

echo "=== 5. Deploy ${FN_NAME} (--install-dependency ${INSTALL_DEPS}) ==="
tcb fn deploy "$FN_NAME" --force --install-dependency "$INSTALL_DEPS" --cwd "$DEPLOY_DIR" -e "$ENV_ID"

echo "=== 6. Post-deploy byte-for-byte verification ==="
mkdir -p "${VERIFY_DIR}/${FN_NAME}"
tcb fn code download "$FN_NAME" "${VERIFY_DIR}/${FN_NAME}" -e "$ENV_ID"
diff -rq -x node_modules "${DEPLOY_DIR}/${FN_NAME}" "${VERIFY_DIR}/${FN_NAME}"
echo "OK    Live ${FN_NAME} matches deployed files byte-for-byte."
echo "NOTE  Do NOT share or commit any *.detail-* files under ${BACKUP_BASE}."
echo "ROLLBACK: ${ROLLBACK_CMD}"
