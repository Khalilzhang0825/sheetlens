@echo off
REM Double-click on Windows to launch SheetLens v2 in standalone Desktop App mode.
cd /d "%~dp0"
echo === SheetLens v2 - Local Desktop App ===

if not exist "node_modules" (
  echo [1/3] Installing Node.js dependencies...
  call npm install
)
if not exist "web\node_modules" (
  echo [2/3] Installing Web UI dependencies...
  call npm --prefix web install
)
if not exist ".venv" (
  echo [3/3] Syncing Python 3.12 engine...
  uv sync
)

call npm run desktop
pause
