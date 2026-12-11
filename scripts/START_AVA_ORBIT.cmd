@echo off
setlocal
cd /d "%~dp0\.."
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install a current Node.js LTS release and try again.
  pause
  exit /b 1
)
start "AVA Orbit Server" /min cmd /c "node server.mjs"
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:4173"
endlocal
