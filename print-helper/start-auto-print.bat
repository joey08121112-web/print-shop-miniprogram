@echo off
rem milo auto-print helper launcher (Windows). Restarts itself if it exits unexpectedly.
title milo auto-print - do not close
cd /d "%~dp0"
:loop
node auto-print.cjs
if %ERRORLEVEL%==2 (
  echo.
  echo Another auto-print window is already running on this PC. Press any key to close this duplicate window.
  pause >nul
  exit /b 2
)
echo Helper exited, restarting in 10 seconds...
timeout /t 10 /nobreak >nul
goto loop
