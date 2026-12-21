#!/usr/bin/env python3
"""Owner-only hidden input. Never prints or copies the WeChat secret."""
import getpass, os, pathlib, re
if os.geteuid() != 0:
    raise SystemExit('请在打印服务器上以 root 运行。')
target = pathlib.Path('/etc/milo/runtime.env')
if not target.is_file():
    raise SystemExit('请先完成服务器初始化。')
secret = getpass.getpass('输入本小程序 AppSecret（输入不显示，不要发到聊天）：').strip()
if not re.fullmatch(r'[a-fA-F0-9]{32}', secret):
    raise SystemExit('格式不正确，配置未修改。')
lines = [line for line in target.read_text().splitlines() if not line.startswith(('WECHAT_APP_ID=', 'WECHAT_APP_SECRET='))]
temporary = target.with_suffix('.wechat-tmp')
with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as file:
    file.write('\n'.join(lines) + '\nWECHAT_APP_ID=touristappid\nWECHAT_APP_SECRET=' + secret + '\n')
os.replace(temporary, target)
print('微信登录配置已保存，密钥没有输出。请重新创建网页容器以启用。')
