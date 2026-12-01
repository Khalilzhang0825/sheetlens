#!/usr/bin/env python3
"""Curates and materializes Track 3: Microsoft HiTab (ACL 2022, Oct 2025 quality-checked test split).

Selects 30 distinct real StatCan/NSF hierarchical tables with multi-level merged
headers and exact official cell provenance (`reference_cells_map`):
  - 20 Messy tasks: multi-cell aggregations (sum, diff, div, argmax, argmin, pair-argmax, max)
  - 10 Clean tasks: multi-level hierarchical header lookups (none)

Workbooks are materialized into `eval/hitab/.cache/workbooks/` (gitignored) preserving
title banners (Row 1), exact OOXML merged regions, and left-header hierarchy indentation
at the exact `(row + 3, col + 1)` grid offset matching HiTab's `reference_cells_map`.
"""

from __future__ import annotations

import json
import re
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.styles import Alignment, Font
from openpyxl.utils import get_column_letter

HITAB_RAW_BASE = "https://raw.githubusercontent.com/microsoft/HiTab/main/data"
TEST_JSONL_URL = f"{HITAB_RAW_BASE}/test_samples_qualitycheck.jsonl"
TABLES_ZIP_URL = f"{HITAB_RAW_BASE}/tables.zip"

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
CACHE_DIR = HERE / ".cache"
WORKBOOKS_DIR = CACHE_DIR / "workbooks"
MANIFEST_PATH = HERE / "manifest.json"

_NUM_RE = re.compile(r"^-?\d+(?:,\d{3})*(?:\.\d+)?%?$")
_COORD_RE = re.compile(r"^([A-Z]+)(\d+)$")
_TUPLE_RE = re.compile(r"^\((\d+),\s*(\d+)\)$")

MESSY_AGGS = ("sum", "diff", "div", "argmax", "argmin", "pair-argmax", "max")


def ensure_cached_assets() -> tuple[Path, Path]:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    jsonl_path = CACHE_DIR / "test_samples_qualitycheck.jsonl"
    zip_path = CACHE_DIR / "tables.zip"
    if not jsonl_path.exists():
        urllib.request.urlretrieve(TEST_JSONL_URL, jsonl_path)
    if not zip_path.exists():
        urllib.request.urlretrieve(TABLES_ZIP_URL, zip_path)
    return jsonl_path, zip_path


def _collect_left_depths(node: dict[str, Any], depth: int, out: dict[int, int]) -> None:
    r = node.get("row_index")
    if isinstance(r, int) and r >= 0:
        out[r] = min(out.get(r, depth), depth)
    for ch in node.get("children") or []:
        _collect_left_depths(ch, depth + 1, out)


def _parse_cell_value(raw: Any, is_header: bool) -> Any:
    if not isinstance(raw, str):
        return raw
    s = raw.strip()
    if not s or is_header:
        return s
    if _NUM_RE.match(s):
        is_pct = s.endswith("%")
        num_str = s[:-1] if is_pct else s
        num_str = num_str.replace(",", "")
        try:
            val = float(num_str)
            if not is_pct and val.is_integer() and "." not in num_str:
                return int(val)
            return val
        except ValueError:
            return s
    return s


def materialize_hitab_xlsx(raw_table: dict[str, Any], out_path: Path) -> None:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Table"

    texts: list[list[Any]] = raw_table.get("texts") or []
    ncols = max((len(r) for r in texts), default=1)
    top_h = int(raw_table.get("top_header_rows_num") or 1)
    left_h = int(raw_table.get("left_header_columns_num") or 1)

    title = str(raw_table.get("title") or "").strip()
    ws.cell(1, 1, title).font = Font(bold=True, size=11)
    if ncols > 1:
        ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=ncols)

    left_depths: dict[int, int] = {}
    if isinstance(raw_table.get("left_root"), dict):
        _collect_left_depths(raw_table["left_root"], -1, left_depths)

    merged_regions: list[dict[str, int]] = raw_table.get("merged_regions") or []
    merged_non_anchors: set[tuple[int, int]] = set()
    for reg in merged_regions:
        fr, lr = int(reg["first_row"]), int(reg["last_row"])
        fc, lc = int(reg["first_column"]), int(reg["last_column"])
        for rr in range(fr, lr + 1):
            for cc in range(fc, lc + 1):
                if (rr, cc) != (fr, fc):
                    merged_non_anchors.add((rr, cc))

    for r_idx, row_vals in enumerate(texts):
        excel_r = r_idx + 3
        for c_idx, val in enumerate(row_vals):
            if (r_idx, c_idx) in merged_non_anchors:
                continue
            excel_c = c_idx + 1
            is_hdr = r_idx < top_h or c_idx < left_h
            parsed = _parse_cell_value(val, is_header=is_hdr)
            cell = ws.cell(excel_r, excel_c, parsed if parsed != "" else None)
            if r_idx < top_h:
                cell.font = Font(bold=True)
            elif c_idx == 0 and r_idx in left_depths and left_depths[r_idx] > 0:
                cell.alignment = Alignment(indent=min(left_depths[r_idx], 5))

    for reg in merged_regions:
        fr, lr = int(reg["first_row"]) + 3, int(reg["last_row"]) + 3
        fc, lc = int(reg["first_column"]) + 1, int(reg["last_column"]) + 1
        if lr > fr or lc > fc:
            ws.merge_cells(start_row=fr, start_column=fc, end_row=lr, end_column=lc)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(out_path)


def _extract_provenance(sample: dict[str, Any]) -> list[dict[str, Any]]:
    rcm = sample.get("reference_cells_map") or {}
    cells: list[str] = []
    rows: list[int] = []
    for coord_str, tup_str in rcm.items():
        m1 = _COORD_RE.match(coord_str)
        m2 = _TUPLE_RE.match(tup_str)
        if not (m1 and m2):
            continue
        tr, tc = int(m2.group(1)), int(m2.group(2))
        excel_r = tr + 3
        excel_c = tc + 1
        expected_coord = f"{get_column_letter(excel_c)}{excel_r}"
        if expected_coord == coord_str:
            cells.append(coord_str)
            rows.append(excel_r)
    if not cells:
        return []
    uniq_rows = sorted(set(rows))
    return [
        {
            "sheet": "Table",
            "row_ranges": [[r, r] for r in uniq_rows],
            "cells": sorted(set(cells)),
            "excluded_summary_rows": [],
        }
    ]


def build_hitab_suite(messy_target: int = 20, clean_target: int = 10) -> dict[str, Any]:
    jsonl_path, zip_path = ensure_cached_assets()
    samples = [json.loads(line) for line in jsonl_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    zf = zipfile.ZipFile(zip_path)
    raw_names = set(zf.namelist())

    candidates_by_agg: dict[str, list[dict[str, Any]]] = {}
    table_cache: dict[str, dict[str, Any]] = {}

    for s in samples:
        if s.get("table_source") not in ("statcan", "nsf"):
            continue
        ans_list = s.get("answer")
        if not isinstance(ans_list, list) or len(ans_list) != 1:
            continue
        ans = ans_list[0]
        if not isinstance(ans, (int, float, str)):
            continue
        if isinstance(ans, str) and not ans.strip():
            continue
        aggs = s.get("aggregation") or []
        if len(aggs) != 1:
            continue
        agg = aggs[0]
        if agg != "none" and agg not in MESSY_AGGS:
            continue
        prov = _extract_provenance(s)
        if not prov:
            continue
        tid = str(s["table_id"])
        raw_entry = f"tables/raw/{tid}.json"
        if raw_entry not in raw_names:
            continue
        if tid not in table_cache:
            table_cache[tid] = json.loads(zf.read(raw_entry))
        rt = table_cache[tid]
        texts = rt.get("texts") or []
        if len(texts) < 6 or len(texts) > 45:
            continue
        if int(rt.get("top_header_rows_num") or 1) < 2 or len(rt.get("merged_regions") or []) < 2:
            continue
        candidates_by_agg.setdefault(agg, []).append(s)

    for agg in candidates_by_agg:
        candidates_by_agg[agg].sort(key=lambda x: (str(x["table_id"]), str(x["id"])))

    used_tables: set[str] = set()
    picked: list[tuple[str, dict[str, Any]]] = []

    agg_cycle = [a for a in MESSY_AGGS if candidates_by_agg.get(a)]
    idx_map = {a: 0 for a in agg_cycle}
    while len(picked) < messy_target and agg_cycle:
        progressed = False
        for agg in list(agg_cycle):
            lst = candidates_by_agg[agg]
            while idx_map[agg] < len(lst):
                cand = lst[idx_map[agg]]
                idx_map[agg] += 1
                tid = str(cand["table_id"])
                if tid in used_tables:
                    continue
                used_tables.add(tid)
                picked.append(("Messy", cand))
                progressed = True
                break
            if len(picked) >= messy_target:
                break
        if not progressed:
            break

    clean_count = 0
    for cand in candidates_by_agg.get("none", []):
        if clean_count >= clean_target:
            break
        tid = str(cand["table_id"])
        if tid in used_tables:
            continue
        used_tables.add(tid)
        picked.append(("Clean", cand))
        clean_count += 1

    tasks: list[dict[str, Any]] = []
    for bucket, s in picked:
        tid = str(s["table_id"])
        wb_path = WORKBOOKS_DIR / f"hitab_{tid}.xlsx"
        materialize_hitab_xlsx(table_cache[tid], wb_path)
        rel_path = wb_path.relative_to(REPO_ROOT).as_posix()

        ans = s["answer"][0]
        agg = s["aggregation"][0]
        if isinstance(ans, (int, float)):
            exp_ans = {
                "type": "number",
                "value": float(ans) if isinstance(ans, float) and not ans.is_integer() else int(ans),
                "tolerance_abs": 0.05,
                "tolerance_rel": 0.01,
                "unit": None,
            }
        else:
            exp_ans = {
                "type": "string",
                "value": str(ans).strip(),
                "tolerance_abs": None,
                "tolerance_rel": None,
                "unit": None,
            }

        cat_map = {
            "none": "Lookup",
            "sum": "Calculate",
            "diff": "Calculate",
            "div": "Calculate",
            "argmax": "Compare",
            "argmin": "Compare",
            "pair-argmax": "Compare",
            "max": "Compare",
        }
        tasks.append(
            {
                "task_id": f"hitab-{s['table_source']}-{tid}-{s['id'][:6]}",
                "track": "hitab",
                "bucket": bucket,
                "category": cat_map.get(agg, "Reasoning"),
                "workbook_rel_path": rel_path,
                "prompt": str(s["question"]).strip(),
                "language": "en",
                "expected_answer": exp_ans,
                "expected_provenance": _extract_provenance(s),
                "expected_hazards": ["MULTI_LEVEL_HEADER"],
                "is_ambiguity_task": False,
                "expected_ambiguity_type": None,
                "rubric_notes": f"HiTab ACL 2022 ({s['table_source']}, table={tid}, agg={agg}, formula={s.get('answer_formulas')})",
            }
        )

    manifest = {
        "track": "hitab",
        "source": "microsoft/HiTab@main (ACL 2022, data/test_samples_qualitycheck.jsonl)",
        "task_count": len(tasks),
        "tasks": tasks,
    }
    MANIFEST_PATH.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return manifest


if __name__ == "__main__":
    m = build_hitab_suite()
    by_b: dict[str, int] = {}
    for t in m["tasks"]:
        by_b[t["bucket"]] = by_b.get(t["bucket"], 0) + 1
    print(f"Built HiTab Track 3 manifest: {m['task_count']} tasks ({by_b}) -> {MANIFEST_PATH}")
