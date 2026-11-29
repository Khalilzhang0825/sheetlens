"""Offline tests for the MiMoTable read-only subset adapter, manifest and fetch script (Ticket 12)."""
from __future__ import annotations

import copy
import importlib.util
import json
import shutil
import sys
from pathlib import Path

import openpyxl
import pytest

MIMO_DIR = Path(__file__).resolve().parents[2] / "eval" / "mimotable"


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, MIMO_DIR / filename)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


adapter = _load("mimotable_adapter", "adapter.py")
fetch = _load("mimotable_fetch", "fetch_mimotable.py")

EVAL_TASK_KEYS = {
    "task_id", "track", "bucket", "category", "workbook_rel_path", "prompt", "language", "expected_answer",
    "expected_provenance", "expected_hazards", "is_ambiguity_task", "expected_ambiguity_type", "rubric_notes",
}
ANSWER_KEYS = {"type", "value", "tolerance_abs", "tolerance_rel", "unit"}
SHARED_ANSWER_TYPES = {"number", "string", "table", "qualitative_rubric"}
SMOKE_DIR = MIMO_DIR / "smoke_fixture"


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    """Zero network access: any attempt to open a socket fails the test."""
    import socket

    def boom(*a, **k):
        raise AssertionError("network access attempted in offline test")

    monkeypatch.setattr(socket, "create_connection", boom)
    monkeypatch.setattr(socket.socket, "connect", boom)


# ---- curated manifest -------------------------------------------------------------------------

def test_manifest_counts_categories_buckets():
    manifest = adapter.load_manifest(adapter.MANIFEST_PATH)
    tasks = manifest["tasks"]
    assert 30 <= len(tasks) <= 50
    assert len({t["task_id"] for t in tasks}) == len(tasks)
    assert {t["category"] for t in tasks} <= {"Lookup", "Compare", "Calculate", "Reasoning"}
    assert {t["bucket"] for t in tasks} == {"Clean", "Messy"}
    for t in tasks:
        ops = set(t["meta_operation_list"])
        assert not ops & {"Edit", "Visualize"}, t["task_id"]
        assert not t.get("output_file_list")
        assert t["question"] and t["answer"]
        assert len(t["workbook_sha256"]) == 64
    assert {t["language_dir"] for t in tasks} == {"chinese", "english"}


def test_manifest_provenance_is_transparent():
    prov = adapter.load_manifest(adapter.MANIFEST_PATH)["provenance"]
    assert prov["source"] == "jasonNLP/MiMoTable"
    assert prov["cache_status"] == "requires_fetch_for_live_run"
    assert prov["upstream_commit"] and prov["license"] == "MIT"


def test_load_tasks_normalizes_to_shared_evaltask_schema():
    tasks = adapter.load_tasks()
    assert 30 <= len(tasks) <= 50
    for t in tasks:
        assert set(t) == EVAL_TASK_KEYS
        assert t["track"] == "mimotable"
        assert t["bucket"] in ("Clean", "Messy")
        assert t["category"] in ("Lookup", "Compare", "Calculate", "Reasoning")
        assert t["language"] in ("zh", "en")
        assert set(t["expected_answer"]) == ANSWER_KEYS
        assert t["expected_answer"]["type"] in SHARED_ANSWER_TYPES
        assert t["expected_answer"]["type"] == "qualitative_rubric"
        assert isinstance(t["expected_provenance"], list)
        assert isinstance(t["expected_hazards"], list)
        assert t["is_ambiguity_task"] is False and t["expected_ambiguity_type"] is None
        assert isinstance(t["rubric_notes"], str) and t["rubric_notes"]
        assert t["workbook_rel_path"].startswith("eval/mimotable/.cache/data/")
        assert t["task_id"].startswith(f"mimotable-{t['language']}-")


def test_expected_answer_type_in_shared_enum():
    for t in adapter.load_tasks() + adapter.load_smoke_tasks():
        assert t["expected_answer"]["type"] in SHARED_ANSWER_TYPES
        assert t["expected_answer"]["type"] == "qualitative_rubric"


def test_normalization_preserves_official_text():
    raw = {t["task_id"]: t for t in adapter.load_manifest(adapter.MANIFEST_PATH)["tasks"]}
    for t in adapter.load_tasks():
        assert t["prompt"] == raw[t["task_id"]]["question"]
        assert t["expected_answer"]["value"] == raw[t["task_id"]]["answer"]


def test_bucket_follows_official_table_difficulty():
    raw = {t["task_id"]: t for t in adapter.load_manifest(adapter.MANIFEST_PATH)["tasks"]}
    for t in adapter.load_tasks():
        simple = raw[t["task_id"]]["table_difficulty"] == "simple table"
        assert (t["bucket"] == "Clean") == simple


def test_category_precedence():
    d = adapter.derive_category
    assert d(["Lookup"]) == "Lookup"
    assert d(["Lookup", "Compare"]) == "Compare"
    assert d(["Lookup", "Calculate", "Compare"]) == "Calculate"
    assert d(["Lookup", "Calculate", "Reasoning"]) == "Reasoning"


def test_manifest_size_bounds_enforced(tmp_path):
    manifest = adapter.load_manifest(adapter.MANIFEST_PATH)
    manifest["tasks"] = manifest["tasks"][:29]
    p = tmp_path / "m.json"
    p.write_text(json.dumps(manifest), encoding="utf-8")
    with pytest.raises(adapter.MiMoTableValidationError, match="expected 30"):
        adapter.load_tasks(p)


def test_manifest_wrong_source_rejected():
    with pytest.raises(adapter.MiMoTableValidationError, match="provenance.source"):
        adapter.validate_manifest({"provenance": {"source": "other"}, "tasks": []})


# ---- Edit / Visualize rejection ---------------------------------------------------------------

def _raw_smoke():
    return copy.deepcopy(adapter.load_manifest(adapter.SMOKE_MANIFEST_PATH)["tasks"][0])


@pytest.mark.parametrize("op", ["Edit", "Visualize"])
def test_edit_and_visualize_rejected_loudly(op):
    raw = _raw_smoke()
    raw["meta_operation_list"] = ["Lookup", op]
    raw.pop("category")
    with pytest.raises(adapter.MiMoTableValidationError, match="Edit/Visualize rejected"):
        adapter.normalize_task(raw)


@pytest.mark.parametrize("op", ["Edit", "Visualize"])
def test_manifest_containing_edit_or_visualize_fails_whole_load(op, tmp_path):
    manifest = adapter.load_manifest(adapter.SMOKE_MANIFEST_PATH)
    manifest["tasks"][1]["meta_operation_list"] = [op]
    manifest["tasks"][1].pop("category")
    p = tmp_path / "m.json"
    p.write_text(json.dumps(manifest), encoding="utf-8")
    with pytest.raises(adapter.MiMoTableValidationError, match="Edit/Visualize rejected"):
        adapter.load_tasks(p, min_tasks=2, max_tasks=3)


def test_output_files_rejected():
    raw = _raw_smoke()
    raw["output_file_list"] = ["out.xlsx"]
    with pytest.raises(adapter.MiMoTableValidationError, match="output files"):
        adapter.normalize_task(raw)


def test_inconsistent_explicit_bucket_or_category_rejected():
    raw = _raw_smoke()
    raw["bucket"] = "Messy" if raw["bucket"] == "Clean" else "Clean"
    with pytest.raises(adapter.MiMoTableValidationError, match="bucket"):
        adapter.normalize_task(raw)
    raw = _raw_smoke()
    raw["category"] = "Reasoning" if raw["category"] != "Reasoning" else "Lookup"
    with pytest.raises(adapter.MiMoTableValidationError, match="category"):
        adapter.normalize_task(raw)


def test_unknown_operation_and_missing_field_rejected():
    raw = _raw_smoke()
    raw["meta_operation_list"] = ["Summon"]
    raw.pop("category")
    with pytest.raises(adapter.MiMoTableValidationError, match="unknown"):
        adapter.normalize_task(raw)
    raw = _raw_smoke()
    del raw["question"]
    with pytest.raises(adapter.MiMoTableValidationError, match="missing required field"):
        adapter.normalize_task(raw)


# ---- offline smoke fixture --------------------------------------------------------------------

def test_smoke_fixture_tasks_and_real_workbooks():
    tasks = adapter.load_smoke_tasks()
    assert 2 <= len(tasks) <= 3
    assert {t["track"] for t in tasks} == {"mimotable"}
    assert {t["bucket"] for t in tasks} == {"Clean", "Messy"}
    assert {t["language"] for t in tasks} == {"zh", "en"}
    assert {"Lookup", "Calculate", "Reasoning"} <= {t["category"] for t in tasks}
    for t in tasks:
        assert set(t) == EVAL_TASK_KEYS
        assert t["expected_answer"]["type"] in SHARED_ANSWER_TYPES
        assert t["workbook_rel_path"].startswith("eval/mimotable/smoke_fixture/data/")
        path = adapter.resolve_workbook_path(t)
        assert path == adapter.REPO_ROOT / t["workbook_rel_path"]
        assert path.is_file(), path
        wb = openpyxl.load_workbook(path, read_only=True)
        ws = wb[wb.sheetnames[0]]
        assert ws.max_row >= 2 and ws.max_column >= 2
        wb.close()


def test_smoke_manifest_mirrors_raw_mimotable_schema():
    raw_keys = {"spreadsheet_list", "table_type", "table_difficulty", "question", "meta_operation_list",
                "question_difficulty", "answer"}
    for t in adapter.load_manifest(adapter.SMOKE_MANIFEST_PATH)["tasks"]:
        assert raw_keys <= set(t)
        assert t["spreadsheet_list"][0].startswith("./spreadsheet/")


def test_smoke_workbooks_match_manifest_hashes():
    for t in adapter.load_manifest(adapter.SMOKE_MANIFEST_PATH)["tasks"]:
        path = SMOKE_DIR / "data" / t["language_dir"] / t["spreadsheet_list"][0]
        assert fetch.sha256_hex(path.read_bytes()) == t["workbook_sha256"]


# ---- fetch script -----------------------------------------------------------------------------

def _make_checkout(root: Path) -> Path:
    """A minimal MiMoTable-shaped checkout (workbooks + problems.json) built from the smoke fixture."""
    shutil.copytree(SMOKE_DIR / "data", root / "data")
    lines: dict[str, dict[int, str]] = {}
    for t in adapter.load_manifest(adapter.SMOKE_MANIFEST_PATH)["tasks"]:
        row = {k: t[k] for k in ("spreadsheet_list", "table_type", "table_difficulty", "question",
                                 "meta_operation_list", "question_difficulty", "answer")}
        lines.setdefault(t["language_dir"], {})[t["source_line"]] = json.dumps(row, ensure_ascii=False)
    for lang, rows in lines.items():
        out = [rows.get(i, "{}") for i in range(1, max(rows) + 1)]
        (root / "data" / lang / "problems.json").write_text("\n".join(out) + "\n", encoding="utf-8")
    return root


def test_fetch_source_dir_imports_and_verifies(tmp_path, capsys):
    checkout = _make_checkout(tmp_path / "MiMoTable")
    cache = tmp_path / "cache"
    code = fetch.main(["--manifest", str(adapter.SMOKE_MANIFEST_PATH), "--source-dir", str(checkout),
                       "--cache-dir", str(cache)])
    assert code == 0
    assert "3 imported" in capsys.readouterr().out
    for t in adapter.load_manifest(adapter.SMOKE_MANIFEST_PATH)["tasks"]:
        dest = cache / "data" / t["language_dir"] / t["spreadsheet_list"][0]
        assert fetch.sha256_hex(dest.read_bytes()) == t["workbook_sha256"]
    # second run is a pure cache hit
    assert fetch.main(["--manifest", str(adapter.SMOKE_MANIFEST_PATH), "--source-dir", str(checkout),
                       "--cache-dir", str(cache)]) == 0
    assert "3 already cached" in capsys.readouterr().out


def test_fetch_source_dir_missing_file_is_actionable(tmp_path, capsys):
    checkout = _make_checkout(tmp_path / "MiMoTable")
    victim = next((checkout / "data" / "english" / "spreadsheet").glob("*.xlsx"))
    victim.unlink()
    code = fetch.main(["--manifest", str(adapter.SMOKE_MANIFEST_PATH), "--source-dir", str(checkout),
                       "--cache-dir", str(tmp_path / "cache")])
    err = capsys.readouterr().err
    assert code == fetch.EXIT_MISSING
    assert "missing source file" in err and "git clone https://github.com/jasonNLP/MiMoTable" in err


def test_fetch_nonexistent_source_dir(tmp_path, capsys):
    code = fetch.main(["--manifest", str(adapter.SMOKE_MANIFEST_PATH), "--source-dir", str(tmp_path / "nope"),
                       "--cache-dir", str(tmp_path / "cache")])
    assert code == fetch.EXIT_MISSING
    assert "does not exist" in capsys.readouterr().err


def test_fetch_hash_mismatch_not_published(tmp_path, capsys):
    checkout = _make_checkout(tmp_path / "MiMoTable")
    victim = next((checkout / "data" / "english" / "spreadsheet").glob("*.xlsx"))
    victim.write_bytes(victim.read_bytes() + b"tamper")
    cache = tmp_path / "cache"
    code = fetch.main(["--manifest", str(adapter.SMOKE_MANIFEST_PATH), "--source-dir", str(checkout),
                       "--cache-dir", str(cache)])
    assert code == fetch.EXIT_INTEGRITY
    assert "integrity check failed" in capsys.readouterr().err
    assert not list(cache.rglob(victim.name))


def test_fetch_unreadable_workbook_with_matching_hash(tmp_path, capsys):
    checkout = _make_checkout(tmp_path / "MiMoTable")
    manifest = adapter.load_manifest(adapter.SMOKE_MANIFEST_PATH)
    t = manifest["tasks"][0]
    bad = b"not a zip file"
    (checkout / "data" / t["language_dir"] / t["spreadsheet_list"][0]).write_bytes(bad)
    t["workbook_sha256"] = fetch.sha256_hex(bad)
    mpath = tmp_path / "m.json"
    mpath.write_text(json.dumps(manifest), encoding="utf-8")
    code = fetch.main(["--manifest", str(mpath), "--source-dir", str(checkout), "--cache-dir", str(tmp_path / "c")])
    assert code == fetch.EXIT_INTEGRITY
    assert "not a readable .xlsx" in capsys.readouterr().err


def test_fetch_official_row_mismatch_detected(tmp_path, capsys):
    checkout = _make_checkout(tmp_path / "MiMoTable")
    manifest = adapter.load_manifest(adapter.SMOKE_MANIFEST_PATH)
    manifest["tasks"][0]["answer"] = "tampered answer"
    mpath = tmp_path / "m.json"
    mpath.write_text(json.dumps(manifest), encoding="utf-8")
    code = fetch.main(["--manifest", str(mpath), "--source-dir", str(checkout), "--cache-dir", str(tmp_path / "c")])
    assert code == fetch.EXIT_INTEGRITY
    assert "differs from the manifest" in capsys.readouterr().err


def test_fetch_offline_gives_actionable_error(tmp_path, capsys, monkeypatch):
    import urllib.error

    def offline(*a, **k):
        raise urllib.error.URLError("Temporary failure in name resolution")

    monkeypatch.setattr(fetch.urllib.request, "urlopen", offline)
    cache = tmp_path / "cache"
    code = fetch.main(["--manifest", str(adapter.SMOKE_MANIFEST_PATH), "--cache-dir", str(cache)])
    err = capsys.readouterr().err
    assert code == fetch.EXIT_NETWORK
    assert "offline" in err and "--source-dir" in err
    assert not list(cache.rglob("*.xlsx"))


def test_fetch_downloads_via_url_with_pinned_commit(tmp_path, monkeypatch):
    """URL path (no real network): urlopen is stubbed to serve the smoke workbooks by pinned-commit URL."""
    import io

    seen = []

    def fake_urlopen(url, timeout=None):
        seen.append(url)
        rel = url.split("/", 6)[-1]
        from urllib.parse import unquote
        return io.BytesIO((SMOKE_DIR / unquote(rel)).read_bytes())

    monkeypatch.setattr(fetch.urllib.request, "urlopen", fake_urlopen)
    code = fetch.main(["--manifest", str(adapter.SMOKE_MANIFEST_PATH), "--cache-dir", str(tmp_path / "c")])
    assert code == 0
    commit = adapter.load_manifest(adapter.SMOKE_MANIFEST_PATH)["provenance"]["upstream_commit"]
    assert len(seen) == 3 and all(f"/MiMoTable/{commit}/data/" in u for u in seen)
    assert len(list((tmp_path / "c").rglob("*.xlsx"))) == 3


def test_cache_dir_is_gitignored():
    gi = (MIMO_DIR / ".cache" / ".gitignore").read_text()
    assert "*" in gi.split() and "!.gitignore" in gi.split()
