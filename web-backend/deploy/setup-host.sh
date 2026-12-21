#!/usr/bin/env bash
# Ubuntu 22.04/24.04, fresh dedicated server. No account credentials or firewall changes.
set -euo pipefail
[[ $(id -u) = 0 ]] || { echo '请用 sudo bash 执行'; exit 1; }
. /etc/os-release
[[ "$ID" = ubuntu && ( "$VERSION_ID" = 22.04 || "$VERSION_ID" = 24.04 ) ]] || { echo '只支持 Ubuntu 22.04 / 24.04'; exit 1; }
apt-get update
apt-get install -y ca-certificates curl python3
if ! command -v docker >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  cat > /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${UBUNTU_CODENAME:-$VERSION_CODENAME}
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
if ! command -v cloudflared >/dev/null; then
  install -m 0755 -d /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
  echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' > /etc/apt/sources.list.d/cloudflared.list
  apt-get update
  apt-get install -y cloudflared
fi
docker compose version
cloudflared --version
systemctl enable --now docker
echo '运行环境已准备，接下来由店主单独设置后台密码。'
