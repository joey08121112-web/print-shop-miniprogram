#!/bin/zsh
cd -- "$(dirname -- "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  print '请先安装 Node.js，再双击启动网页。'
  read -r '?按回车关闭窗口。'
  exit 1
fi
print '启动后，在浏览器打开 http://127.0.0.1:8091/'
print '此窗口用于保持本地预览运行，按 Control+C 可停止。'
node serve.cjs
