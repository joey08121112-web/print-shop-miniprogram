#!/usr/bin/env bash
# Deterministically pack print-helper delivery zip(s) with pure-ASCII internal paths
# (prevents Windows Explorer garbled filenames from macOS zip archives).
#
# Usage:
#   bash scripts/pack-print-helper.sh \
#     [--out-dir <dir>] \
#     [--s1-prompt <path>] \
#     [--s2-prompt <path>] \
#     [--tag <label>]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATE_STR="$(date +%Y-%m-%d)"
OUT_DIR="${ROOT}/交付/PrintHelper-${DATE_STR}"
S1_PROMPT=""
S2_PROMPT=""
TAG="${DATE_STR}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --s1-prompt) S1_PROMPT="$2"; shift 2 ;;
    --s2-prompt) S2_PROMPT="$2"; shift 2 ;;
    --tag) TAG="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,12p' "$0"
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

AUTO_PRINT="${ROOT}/print-helper/auto-print.cjs"
START_BAT="${ROOT}/print-helper/start-auto-print.bat"

[[ -f "$AUTO_PRINT" ]] || { echo "ERROR: missing $AUTO_PRINT" >&2; exit 1; }
[[ -f "$START_BAT" ]] || { echo "ERROR: missing $START_BAT" >&2; exit 1; }

# 1. Syntax check before packing
node --check "$AUTO_PRINT"

mkdir -p "$OUT_DIR"
TMP_STAGE="$(mktemp -d)"
trap 'rm -rf "$TMP_STAGE"' EXIT

pack_one() {
  local station="$1"     # s1 or s2
  local prompt_src="$2"  # optional path
  local folder="milo-print-${station}"
  local zip_name="milo-print-${station}-${TAG}.zip"
  local stage_dir="${TMP_STAGE}/${folder}"
  local zip_path="${OUT_DIR}/${zip_name}"

  mkdir -p "$stage_dir"
  cp "$AUTO_PRINT" "${stage_dir}/auto-print.cjs"
  cp "$START_BAT" "${stage_dir}/start-auto-print.bat"
  if [[ -n "$prompt_src" ]]; then
    [[ -f "$prompt_src" ]] || { echo "ERROR: prompt file not found: $prompt_src" >&2; exit 1; }
    local upper
    upper="$(echo "$station" | tr '[:lower:]' '[:upper:]')"
    cp "$prompt_src" "${stage_dir}/Agent-Prompt-${upper}.txt"
  fi

  # Verify all internal filenames are strictly pure ASCII
  local non_ascii
  non_ascii="$(cd "$stage_dir" && LC_ALL=C find . -maxdepth 3 | grep -v '^[ -~]*$' || true)"
  if [[ -n "$non_ascii" ]]; then
    echo "ERROR: non-ASCII internal path detected: $non_ascii" >&2
    exit 1
  fi

  (cd "$stage_dir" && shasum -a 256 -- * > SHA256SUMS.txt)

  rm -f "$zip_path"
  (cd "$TMP_STAGE" && zip -rq "$zip_path" "$folder")

  echo "=== Packed: ${zip_path} ==="
  unzip -l "$zip_path"
  shasum -a 256 "$zip_path"
}

if [[ -z "$S1_PROMPT" && -z "$S2_PROMPT" ]]; then
  pack_one "s1" ""
  pack_one "s2" ""
else
  [[ -n "$S1_PROMPT" ]] && pack_one "s1" "$S1_PROMPT"
  [[ -n "$S2_PROMPT" ]] && pack_one "s2" "$S2_PROMPT"
fi
