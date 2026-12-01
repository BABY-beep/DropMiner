@echo off
cd /d "%~dp0"
echo Building the DropMiner installer...
echo The first build downloads tools and takes a few minutes.
where node >nul 2>&1
if errorlevel 1 (
    echo Node.js is not installed. Get it from https://nodejs.org, then run this again.
    pause
    exit /b 1
)
if not exist node_modules\electron-builder call npm install
call npm run dist
if errorlevel 1 (
    echo.
    echo Build failed. Copy the text above and send it to Claude.
    pause
    exit /b 1
)
echo.
echo Done! Your installer is in the dist folder.
start "" "%~dp0dist"
pause
