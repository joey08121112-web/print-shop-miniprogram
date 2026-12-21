#!/usr/bin/env bash
# Deploy admin-web 4-file static whitelist to Cloudflare Pages (your-project-name / main)
# and verify live byte-for-byte SHA-256 (handling Cloudflare Pages' /index.html -> / 308 redirect).
#
# Usage:
#   bash scripts/deploy-cf-pages.sh [--dry-run] [--verify-only]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ADMIN_DIR="${ROOT}/admin-web"
PROJECT="your-project-name"
BRANCH="main"
SITE_URL="https://admin.example.com"
WHITELIST=(index.html quote.js utility.css workbench.css)

DRY_RUN=0
VERIFY_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --verify-only) VERIFY_ONLY=1; shift ;;
    -h|--help)
      sed -n '2,8p' "$0"
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

echo "=== 1. Check shared/*.js mirrors (includes admin-web/quote.js) ==="
(cd "$ROOT" && npm run sync:shared:check)

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

for f in "${WHITELIST[@]}"; do
  [[ -f "${ADMIN_DIR}/${f}" ]] || { echo "ERROR: missing ${ADMIN_DIR}/${f}" >&2; exit 1; }
  cp "${ADMIN_DIR}/${f}" "${STAGE}/${f}"
done

echo "=== 2. Staged 4-file whitelist ==="
(cd "$STAGE" && shasum -a 256 "${WHITELIST[@]}")

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[DRY-RUN] Whitelist staged cleanly (4 files only; admin-preview.* / .bat excluded)."
  exit 0
fi

if [[ "$VERIFY_ONLY" -eq 0 ]]; then
  echo "=== 3. Deploy to Cloudflare Pages (${PROJECT} / ${BRANCH}) ==="
  if command -v wrangler >/dev/null 2>&1; then
    wrangler pages deploy "$STAGE" --project-name="$PROJECT" --branch="$BRANCH"
  else
    npx --yes wrangler pages deploy "$STAGE" --project-name="$PROJECT" --branch="$BRANCH"
  fi
fi

echo "=== 4. Verify live SHA-256 on ${SITE_URL} (using curl -sSL and / for index.html) ==="
TS="$(date +%s)"
ALL_OK=1
for f in "${WHITELIST[@]}"; do
  LOCAL_SHA="$(shasum -a 256 "${ADMIN_DIR}/${f}" | awk '{print $1}')"
  if [[ "$f" == "index.html" ]]; then
    URL="${SITE_URL}/?v=${TS}"
  else
    URL="${SITE_URL}/${f}?v=${TS}"
  fi
  LIVE_SHA="$(curl -sSLf "$URL" | shasum -a 256 | awk '{print $1}')"
  if [[ "$LOCAL_SHA" == "$LIVE_SHA" ]]; then
    printf "  MATCH  %-16s (%s) <- %s\n" "$f" "${LOCAL_SHA:0:12}" "$URL"
  else
    printf "  DIFF!  %-16s local=%s live=%s <- %s\n" "$f" "${LOCAL_SHA:0:12}" "${LIVE_SHA:0:12}" "$URL"
    ALL_OK=0
  fi
done

if [[ "$ALL_OK" -ne 1 ]]; then
  echo "ERROR: one or more live files do not match local SHA-256 (CDN may still be propagating; retry with --verify-only)." >&2
  exit 1
fi
echo "OK    All 4 production files on ${SITE_URL} verified byte-for-byte."
