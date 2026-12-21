@echo off
chcp 65001 >nul
rem Test printing the Plan B anti-mix cover sheet on the configured Windows printer.
rem Usage:
rem   test-cover.bat                       -> 4-file 1-page sample (partial color + full color + B&W + printRange)
rem   test-cover.bat --many                -> 18-file 2-page sample (duplex front+back by default)
rem   test-cover.bat --many --simplex-cover -> 18-file 2-page sample (simplex reverse order, page 1 on top)
title milo anti-mix cover sheet test
cd /d "%~dp0"
node auto-print.cjs --test-cover --delivery %*
echo.
pause
