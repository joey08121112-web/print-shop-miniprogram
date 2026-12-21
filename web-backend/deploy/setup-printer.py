#!/usr/bin/env python3
"""Store only the SHA-256 of the shop printer token. The token itself never leaves the Windows print PC."""
import os, pathlib, re, sys
if os.geteuid() != 0:
    raise SystemExit('请在打印服务器上以 root 运行。')
target = pathlib.Path('/etc/milo/runtime.env')
if not target.is_file():
    raise SystemExit('请先完成服务器初始化。')
digest = (sys.argv[1] if len(sys.argv) > 1 else input('粘贴打印电脑 --init 输出的 64 位指纹：')).strip().lower()
if not re.fullmatch(r'[a-f0-9]{64}', digest):
    raise SystemExit('格式不正确，配置未修改。')
lines = [line for line in target.read_text().splitlines() if not line.startswith('MILO_PRINTER_TOKEN_SHA256=')]
temporary = target.with_suffix('.printer-tmp')
with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as file:
    file.write('\n'.join(lines) + '\nMILO_PRINTER_TOKEN_SHA256=' + digest + '\n')
os.replace(temporary, target)
print('打印机指纹已保存。请重新创建网页容器以启用：bash /opt/milo/current/web-backend/deploy/compose.sh up -d --no-deps web')
