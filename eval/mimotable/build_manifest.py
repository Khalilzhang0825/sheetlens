#!/usr/bin/env python3
"""Reproducibly curate ``manifest.json`` / ``smoke_manifest.json`` from a MiMoTable checkout.

    git clone https://github.com/jasonNLP/MiMoTable.git /tmp/MiMoTable
    python eval/mimotable/build_manifest.py --source-dir /tmp/MiMoTable

Selection is deterministic (no RNG): per (bucket x category) cell, rows passing the quality
filters are ordered by sha1(task_id + SEED) and the first N are taken. Official rows are copied
verbatim; only ``task_id``, ``language_dir``, ``source_line``, ``bucket``, ``category`` and the
workbook ``sha256``/``size_bytes`` are added.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import adapter  # noqa: E402

SEED = "sheetlens-v1"
PER_CELL = 5  # 4 categories x 2 buckets x 5 = 40 tasks
MAX_PER_WORKBOOK = 2
MAX_WORKBOOK_BYTES = 100_000
MAX_ANSWER_CHARS = {"Reasoning": 700}
DEFAULT_MAX_ANSWER_CHARS = 200
# Official reference answers that admit failure / contain no usable ground truth are skipped.
NEGATIVE_MARKERS = ("无法", "未能", "没有提供", "似乎没有", "cannot", "unable", "not provided", "doesn't provide",
                    "does not provide", "failed", "没有找到", "未找到")
RAW_KEYS = ("spreadsheet_list", "table_type", "table_difficulty", "question", "meta_operation_list",
            "question_difficulty", "answer")
# Hand-picked offline smoke tasks: (language_dir, 1-based line in problems.json)
SMOKE_PICKS = (("english", 425), ("chinese", 246), ("chinese", 19))
UPSTREAM_URL = "https://github.com/jasonNLP/MiMoTable"


def load_rows(source: Path, language_dir: str) -> list[dict]:
    path = source / "data" / language_dir / "problems.json"
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def make_entry(source: Path, language_dir: str, line_no: int, row: dict) -> dict:
    lang = adapter.LANGUAGE_DIRS[language_dir]
    entry = {"task_id": f"mimotable-{lang}-{line_no:04d}", "language_dir": language_dir, "source_line": line_no}
    entry.update({k: row[k] for k in RAW_KEYS})
    wb = source / "data" / language_dir / row["spreadsheet_list"][0]
    data = wb.read_bytes()
    entry["workbook_sha256"] = hashlib.sha256(data).hexdigest()
    entry["workbook_size_bytes"] = len(data)
    entry["category"] = adapter.derive_category(row["meta_operation_list"], entry["task_id"])
    entry["bucket"] = adapter.derive_bucket(row["table_difficulty"])
    return entry


def eligible(source: Path, language_dir: str, row: dict) -> bool:
    ops = row.get("meta_operation_list", [])
    if not ops or set(ops) - set(adapter.READ_ONLY_CATEGORIES) or row.get("output_file_list"):
        return False
    if "answer" not in row or len(row.get("spreadsheet_list", [])) != 1:
        return False
    wb = source / "data" / language_dir / row["spreadsheet_list"][0]
    if wb.suffix != ".xlsx" or not wb.is_file() or wb.stat().st_size > MAX_WORKBOOK_BYTES:
        return False
    cat = adapter.derive_category(ops)
    ans = row["answer"]
    if len(ans) > MAX_ANSWER_CHARS.get(cat, DEFAULT_MAX_ANSWER_CHARS):
        return False
    return not any(m in ans.lower() for m in NEGATIVE_MARKERS)


def curate(source: Path) -> list[dict]:
    pool: dict[tuple[str, str], list[dict]] = {}
    for language_dir in adapter.LANGUAGE_DIRS:
        for line_no, row in enumerate(load_rows(source, language_dir), 1):
            if eligible(source, language_dir, row):
                e = make_entry(source, language_dir, line_no, row)
                pool.setdefault((e["bucket"], e["category"]), []).append(e)
    picked: list[dict] = []
    for ci, key in enumerate(sorted(pool)):
        want_zh = 3 if ci % 2 == 0 else 2  # balance zh/en to 20/20 across the 8 cells
        quota = {"zh": want_zh, "en": PER_CELL - want_zh}
        per_wb: dict[str, int] = {}
        ordered = sorted(pool[key], key=lambda e: hashlib.sha1((e["task_id"] + SEED).encode()).hexdigest())
        for e in ordered:
            lang = adapter.LANGUAGE_DIRS[e["language_dir"]]
            wb = e["workbook_sha256"]
            if quota[lang] and per_wb.get(wb, 0) < MAX_PER_WORKBOOK and not any(
                    p["workbook_sha256"] == wb and p["question"] == e["question"] for p in picked):
                picked.append(e)
                quota[lang] -= 1
                per_wb[wb] = per_wb.get(wb, 0) + 1
    return sorted(picked, key=lambda e: e["task_id"])


def provenance(source: Path, cache_status: str, extra: dict) -> dict:
    commit = subprocess.run(["git", "-C", str(source), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    return {"source": "jasonNLP/MiMoTable", "source_url": UPSTREAM_URL, "upstream_commit": commit or None,
            "license": "MIT", "cache_status": cache_status, **extra}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--source-dir", required=True, type=Path, help="local jasonNLP/MiMoTable checkout")
    args = ap.parse_args()
    src = args.source_dir.resolve()
    if not (src / "data" / "english" / "problems.json").is_file():
        print(f"error: {src} is not a MiMoTable checkout (missing data/english/problems.json)", file=sys.stderr)
        return 3

    tasks = curate(src)
    selection = {
        "rules": "read-only (Lookup/Compare/Calculate/Reasoning only; no Edit/Visualize/output files), one .xlsx "
                 f"per task <= {MAX_WORKBOOK_BYTES} bytes, answer <= {DEFAULT_MAX_ANSWER_CHARS} chars "
                 f"(Reasoning <= {MAX_ANSWER_CHARS['Reasoning']}), no failure-admitting reference answers, "
                 f"<= {MAX_PER_WORKBOOK} tasks per workbook, {PER_CELL} per bucket x category cell, "
                 f"order = sha1(task_id + '{SEED}')",
        "category_rule": "highest-precedence meta operation: Reasoning > Calculate > Compare > Lookup",
        "bucket_rule": "Clean = table_difficulty 'simple table'; Messy = 'medium table' | 'hard table'",
        "task_id_rule": "mimotable-<zh|en>-<1-based line number in data/<language_dir>/problems.json>",
    }
    manifest = {"schema_version": 1,
                "provenance": provenance(src, "requires_fetch_for_live_run", {"selection": selection}),
                "tasks": tasks}
    adapter.validate_manifest(manifest, min_tasks=30, max_tasks=50)
    for t in tasks:
        adapter.normalize_task(t)
    out = adapter.MANIFEST_PATH
    out.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {out} ({len(tasks)} tasks)")

    smoke_tasks = []
    for language_dir, line_no in SMOKE_PICKS:
        row = load_rows(src, language_dir)[line_no - 1]
        smoke_tasks.append(make_entry(src, language_dir, line_no, row))
        wb_rel = row["spreadsheet_list"][0]
        dst = adapter.SMOKE_DIR / "data" / language_dir / wb_rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes((src / "data" / language_dir / wb_rel).read_bytes())
    smoke = {"schema_version": 1,
             "provenance": provenance(src, "bundled_offline_smoke_fixture", {"note": "3 real MiMoTable rows + workbooks (MIT)"}),
             "tasks": smoke_tasks}
    adapter.SMOKE_MANIFEST_PATH.write_text(json.dumps(smoke, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {adapter.SMOKE_MANIFEST_PATH} ({len(smoke_tasks)} tasks)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
