#!/usr/bin/env python3
"""Run interactively on the target server. Never prints a password or hash."""
import getpass, hashlib, os, pathlib, secrets, sys
target = pathlib.Path('/etc/milo/runtime.env')
if os.geteuid() != 0:
    raise SystemExit('请以 sudo 运行。')
disabled = '--prepare-preview' in sys.argv
if disabled and target.exists():
    raise SystemExit('配置已存在，不会覆盖。')
if disabled:
    password = secrets.token_hex(32)  # Deliberately discarded: nobody can log in yet.
else:
    password = getpass.getpass('设置店主后台密码（至少 12 位，输入不显示）：')
    repeat = getpass.getpass('再输入一次：')
    if len(password) < 12 or len(password) > 200 or password != repeat:
        raise SystemExit('两次密码须一致，长度 12–200 位。')
salt = secrets.token_hex(16)
digest = hashlib.scrypt(password.encode(), salt=salt.encode(), n=16384, r=8, p=1, dklen=64, maxmem=64*1024*1024).hex()
target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
lines = target.read_text().splitlines() if target.exists() else ['MILO_ORIGIN=https://not-ready.invalid','OFFICE_CONVERTER_TOKEN='+secrets.token_hex(32)]
lines = [line for line in lines if not line.startswith('MILO_ADMIN_HASH=')]
temporary = target.with_suffix('.password-tmp')
with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as file:
    file.write('\n'.join(lines)+'\nMILO_ADMIN_HASH='+salt+':'+digest+'\n')
os.replace(temporary, target)
print('体验配置已创建；店主尚未设置密码，后台登录暂不启用。' if disabled else '密码已保存。后台账号：owner。密码和密钥没有输出。')
