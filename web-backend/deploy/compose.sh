#!/usr/bin/env bash
set -euo pipefail
release_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
export MILO_RELEASE
MILO_RELEASE=$(basename "$release_dir")
exec docker compose --project-name milo --env-file /etc/milo/runtime.env -f "$release_dir/web-backend/deploy/compose.yaml" "$@"
