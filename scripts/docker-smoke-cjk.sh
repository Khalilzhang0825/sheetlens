#!/usr/bin/env bash
set -euo pipefail

# SheetLens v2 Single-Container CJK-Font & LibreOffice Recalculation Smoke Test
# Usage (inside container or against running container):
#   BASE_URL=http://127.0.0.1:3000 ./scripts/docker-smoke-cjk.sh

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
PYTHON_BIN="${PYTHON_BIN:-/app/.venv/bin/python}"
if [ ! -x "$PYTHON_BIN" ]; then
  PYTHON_BIN="$(command -v python3)"
fi

echo "[1/3] Checking GET ${BASE_URL}/api/health ..."
HEALTH_JSON="$(curl -fsS "${BASE_URL}/api/health")"
echo "Health payload: ${HEALTH_JSON}"

"$PYTHON_BIN" - "$HEALTH_JSON" <<'PY'
import json, sys
data = json.loads(sys.argv[1])
assert data.get("status") == "ok", f"Unexpected health status: {data}"
assert data.get("libreoffice", {}).get("available") is True, f"LibreOffice not available: {data}"
assert data.get("libreoffice", {}).get("tier") == "recalculated_verified", f"Unexpected LO tier: {data}"
assert data.get("cjkFonts", {}).get("available") is True, f"CJK fonts not available: {data}"
assert data.get("tiers", {}).get("formulaRecalc") == "recalculated_verified", f"Unexpected formulaRecalc tier: {data}"
assert data.get("tiers", {}).get("cjkFontFidelity") == "verified", f"Unexpected CJK fidelity tier: {data}"
print("OK: /api/health reports recalculated_verified + CJK font fidelity verified.")
PY

echo "[2/3] Checking installed CJK fonts & soffice binary ..."
soffice --version
fc-list :lang=zh | head -n 5

echo "[3/3] Running end-to-end Chinese .xlsx LibreOffice formula recalculation smoke test ..."
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

"$PYTHON_BIN" - "$TMP_DIR" <<'PY'
import os, subprocess, sys, openpyxl
from openpyxl.styles import Alignment

tmp_dir = sys.argv[1]
src_path = os.path.join(tmp_dir, "季度营收明细_Q1.xlsx")
out_dir = os.path.join(tmp_dir, "recalc")
os.makedirs(out_dir, exist_ok=True)

wb = openpyxl.Workbook()
ws = wb.active
ws.title = "华东区汇总"
ws.append(["部门名称", "一月营收（万元）", "二月营收（万元）", "季度合计"])
ws.append(["华东直营事业部（重点客户）", 1250.5, 1480.25, "=SUM(B2:C2)"])
ws.append(["华南渠道事业部（分销网络）", 980.0, 1120.75, "=SUM(B3:C3)"])
ws.append(["总计", "=SUM(B2:B3)", "=SUM(C2:C3)", "=SUM(D2:D3)"])
ws["A2"].alignment = Alignment(wrap_text=True)
ws.column_dimensions["A"].width = 28
ws.column_dimensions["B"].width = 18
ws.column_dimensions["C"].width = 18
ws.column_dimensions["D"].width = 18
wb.save(src_path)

env = os.environ.copy()
env["HOME"] = tmp_dir
subprocess.run(
    [
        "soffice",
        "--headless",
        "--norestore",
        "--nolockcheck",
        "--convert-to",
        "xlsx",
        "--outdir",
        out_dir,
        src_path,
    ],
    check=True,
    env=env,
    timeout=60,
)

recalc_path = os.path.join(out_dir, "季度营收明细_Q1.xlsx")
assert os.path.exists(recalc_path), "LibreOffice failed to produce recalculated workbook"

wb_val = openpyxl.load_workbook(recalc_path, data_only=True)
ws_val = wb_val["华东区汇总"]
assert abs(float(ws_val["D2"].value) - 2730.75) < 1e-6, f"Unexpected D2: {ws_val['D2'].value}"
assert abs(float(ws_val["D3"].value) - 2100.75) < 1e-6, f"Unexpected D3: {ws_val['D3'].value}"
assert abs(float(ws_val["D4"].value) - 4831.5) < 1e-6, f"Unexpected D4: {ws_val['D4'].value}"
print("OK: Chinese .xlsx recalculated cleanly via LibreOffice Headless (D4=4831.5).")
PY

echo "ALL CJK DOCKER SMOKE CHECKS PASSED."
