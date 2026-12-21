#!/usr/bin/env bash
# Retains the database and files. No volume deletion, destructive down, or pruning.
set -euo pipefail
[[ $(id -u) = 0 ]] || exit 1
previous=$(cat /var/lib/milo/previous-release)
[[ "$previous" == /opt/milo/releases/* && -d "$previous" ]] || { echo '没有可回退版本'; exit 1; }
ln -sfn "$previous" /opt/milo/current
bash /opt/milo/current/web-backend/deploy/compose.sh up -d --no-build
systemctl restart milo-tunnel.service
echo '已回退应用。数据保留，临时入口会变化。'
