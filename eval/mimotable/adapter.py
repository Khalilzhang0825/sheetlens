"""MiMoTable read-only subset adapter.

Normalizes raw MiMoTable rows (``jasonNLP/MiMoTable`` ``problems.json`` schema plus the
curation fields added by ``build_manifest.py``) into the shared EvalTask schema used by
the 3-Arm Ablation harness (identical shape to the synthetic track, ``track="mimotable"``).

Pure stdlib, zero network. ``Edit`` / ``Visualize`` tasks are rejected loudly.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
MANIFEST_PATH = HERE / "manifest.json"
SMOKE_MANIFEST_PATH = HERE / "smoke_fixture" / "smoke_manifest.json"
CACHE_DIR = HERE / ".cache"
SMOKE_DIR = HERE / "smoke_fixture"

TRACK = "mimotable"
READ_ONLY_CATEGORIES = ("Lookup", "Compare", "Calculate", "Reasoning")
FORBIDDEN_CATEGORIES = ("Edit", "Visualize")
BUCKETS = ("Clean", "Messy")
EXPECTED_ANSWER_TYPES = ("number", "string", "table", "qualitative_rubric")
LANGUAGE_DIRS = {"chinese": "zh", "english": "en"}
# A task with several meta operations is filed under the highest-precedence one.
CATEGORY_PRECEDENCE = ("Reasoning", "Calculate", "Compare", "Lookup")

EVAL_TASK_KEYS = (
    "task_id", "track", "bucket", "category", "workbook_rel_path", "prompt", "language",
    "expected_answer", "expected_provenance", "expected_hazards", "is_ambiguity_task",
    "expected_ambiguity_type", "rubric_notes",
)

RUBRIC_NOTES = (
    "Official MiMoTable scoring is LLM-as-judge against the free-text reference answer "
    "(src/performance_evaluation.py): correct if the candidate contains the key information. "
    "expected_answer.value is the unmodified official answer; no numeric tolerance is defined upstream."
)


class MiMoTableValidationError(ValueError):
    """Raised when a MiMoTable row or manifest violates the read-only contract."""


def derive_category(meta_operations: list[str], task_id: str = "?") -> str:
    ops = list(meta_operations)
    bad = [op for op in ops if op in FORBIDDEN_CATEGORIES]
    if bad:
        raise MiMoTableValidationError(
            f"{task_id}: non-read-only meta operation(s) {bad} are not allowed (Edit/Visualize rejected)"
        )
    unknown = [op for op in ops if op not in READ_ONLY_CATEGORIES]
    if unknown or not ops:
        raise MiMoTableValidationError(f"{task_id}: unknown or empty meta_operation_list {ops!r}")
    for cat in CATEGORY_PRECEDENCE:
        if cat in ops:
            return cat
    raise MiMoTableValidationError(f"{task_id}: cannot derive category from {ops!r}")  # pragma: no cover


def derive_bucket(table_difficulty: str) -> str:
    """Clean = upstream ``simple table``; Messy = ``medium table`` / ``hard table``."""
    if table_difficulty == "simple table":
        return "Clean"
    if table_difficulty in ("medium table", "hard table"):
        return "Messy"
    raise MiMoTableValidationError(f"unknown table_difficulty {table_difficulty!r}")


def derive_hazards(table_type: str) -> list[str]:
    hazards = []
    if "complicate header" in table_type:
        hazards.append("multi_level_header")
    if "multiple tables" in table_type:
        hazards.append("multi_table_sheet")
    if "multiple sheets" in table_type:
        hazards.append("multi_sheet")
    return hazards


def _workbook_rel_path(raw: dict[str, Any], root_rel: str) -> str:
    """Path relative to repo root: ``<root_rel>/data/<chinese|english>/spreadsheet/<file>``."""
    sheets = raw.get("spreadsheet_list")
    if not isinstance(sheets, list) or len(sheets) != 1:
        raise MiMoTableValidationError(
            f"{raw.get('task_id', '?')}: exactly one workbook per task is supported, got {sheets!r}"
        )
    lang_dir = raw.get("language_dir")
    rel = sheets[0]
    if rel.startswith("./"):
        rel = rel[2:]
    return f"{root_rel}/data/{lang_dir}/{rel}"


def normalize_task(raw: dict[str, Any], root_rel: str = "eval/mimotable/.cache") -> dict[str, Any]:
    """Raw manifest row -> shared EvalTask dict. Raises MiMoTableValidationError on bad rows."""
    task_id = raw.get("task_id", "?")
    for key in ("task_id", "language_dir", "question", "answer", "meta_operation_list",
                "table_difficulty", "table_type", "spreadsheet_list"):
        if key not in raw:
            raise MiMoTableValidationError(f"{task_id}: missing required field {key!r}")
    if raw.get("output_file_list"):
        raise MiMoTableValidationError(f"{task_id}: has output files; Edit/Visualize tasks are rejected")
    if raw["language_dir"] not in LANGUAGE_DIRS:
        raise MiMoTableValidationError(f"{task_id}: unknown language_dir {raw['language_dir']!r}")
    category = derive_category(raw["meta_operation_list"], task_id)
    bucket = derive_bucket(raw["table_difficulty"])
    if "category" in raw and raw["category"] != category:
        raise MiMoTableValidationError(f"{task_id}: category {raw['category']!r} != derived {category!r}")
    if "bucket" in raw and raw["bucket"] != bucket:
        raise MiMoTableValidationError(f"{task_id}: bucket {raw['bucket']!r} != derived {bucket!r}")
    return {
        "task_id": task_id,
        "track": TRACK,
        "bucket": bucket,
        "category": category,
        "workbook_rel_path": _workbook_rel_path(raw, root_rel),
        "prompt": raw["question"],
        "language": LANGUAGE_DIRS[raw["language_dir"]],
        "expected_answer": {
            "type": "qualitative_rubric",
            "value": raw["answer"],
            "tolerance_abs": None,
            "tolerance_rel": None,
            "unit": None,
        },
        "expected_provenance": [],
        "expected_hazards": derive_hazards(raw["table_type"]),
        "is_ambiguity_task": False,
        "expected_ambiguity_type": None,
        "rubric_notes": RUBRIC_NOTES,
    }


def validate_manifest(manifest: dict[str, Any], *, min_tasks: int = 1, max_tasks: int | None = None) -> None:
    prov = manifest.get("provenance")
    if not isinstance(prov, dict) or prov.get("source") != "jasonNLP/MiMoTable":
        raise MiMoTableValidationError("manifest provenance.source must be 'jasonNLP/MiMoTable'")
    tasks = manifest.get("tasks")
    if not isinstance(tasks, list):
        raise MiMoTableValidationError("manifest 'tasks' must be a list")
    if len(tasks) < min_tasks or (max_tasks is not None and len(tasks) > max_tasks):
        raise MiMoTableValidationError(
            f"manifest has {len(tasks)} tasks; expected {min_tasks}..{max_tasks if max_tasks else 'inf'}"
        )
    ids = [t.get("task_id") for t in tasks]
    if len(set(ids)) != len(ids):
        raise MiMoTableValidationError("duplicate task_id in manifest")


def load_manifest(path: Path | str) -> dict[str, Any]:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def load_tasks(manifest_path: Path | str = MANIFEST_PATH, *, root_rel: str = "eval/mimotable/.cache",
               min_tasks: int = 30, max_tasks: int | None = 50) -> list[dict[str, Any]]:
    """Load + validate the curated manifest (30-50 tasks) as EvalTasks."""
    manifest = load_manifest(manifest_path)
    validate_manifest(manifest, min_tasks=min_tasks, max_tasks=max_tasks)
    return [normalize_task(t, root_rel) for t in manifest["tasks"]]


def load_smoke_tasks() -> list[dict[str, Any]]:
    """Offline smoke fixture (2-3 tasks, real workbooks under ``eval/mimotable/smoke_fixture/``)."""
    return load_tasks(SMOKE_MANIFEST_PATH, root_rel="eval/mimotable/smoke_fixture", min_tasks=2, max_tasks=3)


def resolve_workbook_path(task: dict[str, Any]) -> Path:
    return REPO_ROOT / task["workbook_rel_path"]
