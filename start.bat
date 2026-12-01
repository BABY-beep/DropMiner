@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
    echo Node.js is not installed. Get it from https://nodejs.org and run this again.
    pause
    exit /b 1
)
if not exist node_modules\electron (
    echo Installing DropMiner for the first time, please wait...
    call npm install
    if errorlevel 1 (
        echo npm install failed.
        pause
        exit /b 1
    )
)
start "" npx electron .
