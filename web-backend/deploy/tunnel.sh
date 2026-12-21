#!/usr/bin/env bash
# Rebind the exact CSRF origin whenever a Quick Tunnel receives a new hostname.
set -euo pipefail
umask 077
logfile=/var/log/milo/tunnel.log
rm -f /var/lib/milo/experience-url
: > "$logfile"
cloudflared tunnel --no-autoupdate --protocol http2 --url http://127.0.0.1:8092 > "$logfile" 2>&1 &
tunnel_pid=$!
trap 'kill "$tunnel_pid" 2>/dev/null || true' EXIT
trap 'exit 0' TERM INT
for attempt in $(seq 1 90); do
  kill -0 "$tunnel_pid" 2>/dev/null || { wait "$tunnel_pid"; exit 1; }
  tunnel_url=$(sed -nE 's/.*(https:\/\/[a-z0-9-]+\.trycloudflare\.com).*/\1/p' "$logfile" | head -1)
  if [[ -n "$tunnel_url" ]]; then
    python3 - "$tunnel_url" <<'PY'
import os, pathlib, re, sys
url=sys.argv[1]
assert re.fullmatch(r'https://[a-z0-9-]+\.trycloudflare\.com',url)
p=pathlib.Path('/etc/milo/runtime.env')
lines=[line for line in p.read_text().splitlines() if not line.startswith('MILO_ORIGIN=')]
temporary=p.with_suffix('.tmp')
with os.fdopen(os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600),'w') as f:
    f.write('\n'.join(lines)+'\nMILO_ORIGIN='+url+'\n')
os.replace(temporary,p)
PY
    bash /opt/milo/current/web-backend/deploy/compose.sh up -d --no-deps web
    printf '%s\n' "$tunnel_url" > /var/lib/milo/experience-url
    wait "$tunnel_pid"
    exit 1
  fi
  sleep 1
done
echo '未取得体验入口，请检查出站网络。' >&2
exit 1
