#!/usr/bin/env bash
# Run from an extracted release directory on the NEW print-shop server only.
set -euo pipefail
[[ $(id -u) = 0 ]] || { echo '请用 sudo bash 执行'; exit 1; }
release_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
[[ "$release_dir" == /opt/milo/releases/* ]] || { echo '请先将部署包解压到 /opt/milo/releases/版本名'; exit 1; }
[[ -s /etc/milo/runtime.env ]] || { echo '请先由店主运行 setup-secrets.py 设置密码'; exit 1; }
command -v cloudflared >/dev/null
docker compose version >/dev/null
install -d -m 0700 /var/lib/milo /var/log/milo
install -d -o 1000 -g 1000 -m 0700 /var/lib/milo/data
bash "$release_dir/web-backend/deploy/compose.sh" build --pull
if [[ -L /opt/milo/current ]]; then readlink -f /opt/milo/current > /var/lib/milo/previous-release; fi
ln -sfn "$release_dir" /opt/milo/current
bash "$release_dir/web-backend/deploy/compose.sh" up -d
install -m 0644 "$release_dir/web-backend/deploy/milo-tunnel.service" /etc/systemd/system/milo-tunnel.service
systemctl daemon-reload
systemctl enable milo-tunnel.service
systemctl restart milo-tunnel.service
echo '容器已启动。等待隧道生成入口；本次为测试环境。'
echo '入口确认命令：sudo cat /var/lib/milo/experience-url'
