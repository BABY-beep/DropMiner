@echo off
chcp 65001 >nul
cd /d "%~dp0"
title DropMiner: update the GitHub page only
where node >nul 2>nul
if errorlevel 1 (
    echo Node.js is not installed. Get it from https://nodejs.org, then run this again.
    pause
    exit /b 1
)
node scripts\publish.js --repo-only
pause
