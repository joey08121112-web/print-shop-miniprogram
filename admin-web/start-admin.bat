@echo off
title milo 打印电脑后台（请勿关闭）
cd /d "%~dp0"
start "" cmd /c "timeout /t 1 /nobreak >nul & start http://127.0.0.1:8080/"
node serve.cjs
pause
