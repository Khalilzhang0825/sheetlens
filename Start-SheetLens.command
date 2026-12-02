#!/bin/bash
# Double-click on macOS to launch SheetLens v2 in standalone Desktop App mode.
set -e
cd "$(dirname "$0")"

echo "=== SheetLens v2 — Local Desktop App ==="
if [ ! -d "node_modules" ]; then
  echo "[1/3] Installing Node.js dependencies..."
  npm install
fi
if [ ! -d "web/node_modules" ]; then
  echo "[2/3] Installing Web UI dependencies..."
  npm --prefix web install
fi
if [ ! -d ".venv" ]; then
  echo "[3/3] Syncing Python 3.12 engine (uv sync)..."
  uv sync
fi

npm run desktop
