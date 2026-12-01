@echo off
chcp 65001 >nul
cd /d "%~dp0"
title DropMiner free games probe
echo Checking the free games sites from this PC. This takes about a minute...
echo.
node scripts\probe-freebies.js
echo.
echo Finished. Tell Claude it's done.
pause
