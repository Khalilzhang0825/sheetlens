#!/usr/bin/env python3
"""Fetch / import the MiMoTable workbooks referenced by a manifest into a local git-ignored cache.

    # from upstream (needs network; pinned to manifest.provenance.upstream_commit)
    python eval/mimotable/fetch_mimotable.py
    # from a local official checkout (offline)
    python eval/mimotable/fetch_mimotable.py --source-dir /path/to/MiMoTable

Every workbook is verified against the manifest SHA-256 and opened with openpyxl before it
is published into the cache (``<cache>/data/<chinese|english>/spreadsheet/<file>``).

Exit codes: 0 ok, 1 usage/manifest error, 2 network unavailable, 3 source file missing,
4 integrity failure (hash mismatch / unreadable workbook / row mismatch).
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_MANIFEST = HERE / "manifest.json"
DEFAULT_CACHE = HERE / ".cache"
RAW_URL = "https://raw.githubusercontent.com/jasonNLP/MiMoTable"

EXIT_OK, EXIT_USAGE, EXIT_NETWORK, EXIT_MISSING, EXIT_INTEGRITY = 0, 1, 2, 3, 4


class FetchError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def check_workbook(data: bytes, expected_sha: str, label: str) -> None:
    got = sha256_hex(data)
    if got != expected_sha:
        raise FetchError(EXIT_INTEGRITY, f"integrity check failed for {label}: sha256 {got[:12]}... != manifest "
                         f"{expected_sha[:12]}.... The file differs from the pinned upstream version; re-download it.")
    try:
        import openpyxl
    except ImportError as exc:  # pragma: no cover
        raise FetchError(EXIT_USAGE, "openpyxl is required to verify workbooks (use the project .venv).") from exc
    try:
        wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True)
        if not wb.sheetnames:
            raise ValueError("workbook has no sheets")
        wb.close()
    except Exception as exc:
        raise FetchError(EXIT_INTEGRITY, f"{label} is not a readable .xlsx workbook: {exc}") from exc


def read_source_dir(source: Path, rel: str) -> bytes:
    path = source / rel
    if not path.is_file():
        raise FetchError(EXIT_MISSING, f"missing source file {path}. Is --source-dir a full jasonNLP/MiMoTable "
                         "checkout (git clone https://github.com/jasonNLP/MiMoTable.git)?")
    return path.read_bytes()


def read_url(base_url: str, rel: str, timeout: float) -> bytes:
    url = f"{base_url.rstrip('/')}/{urllib.parse.quote(rel)}"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return resp.read()
    except urllib.error.HTTPError as exc:
        raise FetchError(EXIT_MISSING, f"upstream returned HTTP {exc.code} for {url}. Check the pinned commit in "
                         "the manifest, or use --source-dir with a local checkout.") from exc
    except (urllib.error.URLError, OSError) as exc:
        raise FetchError(EXIT_NETWORK, f"cannot reach {url} ({getattr(exc, 'reason', exc)}). You appear to be "
                         "offline. Re-run with network access, or pass --source-dir /path/to/MiMoTable "
                         "(a local clone of https://github.com/jasonNLP/MiMoTable) to import offline.") from exc


def check_source_row(source: Path, task: dict) -> None:
    """With a local checkout, also confirm the manifest row still equals the official row."""
    path = source / "data" / task["language_dir"] / "problems.json"
    if not path.is_file():
        return
    lines = path.read_text(encoding="utf-8").splitlines()
    try:
        row = json.loads(lines[task["source_line"] - 1])
    except (IndexError, ValueError) as exc:
        raise FetchError(EXIT_INTEGRITY, f"{task['task_id']}: line {task['source_line']} not found in {path}") from exc
    for key in ("question", "answer", "meta_operation_list", "spreadsheet_list"):
        if row.get(key) != task.get(key):
            raise FetchError(EXIT_INTEGRITY, f"{task['task_id']}: official row field {key!r} in {path} differs from "
                             "the manifest (different MiMoTable version?).")


def sync(manifest_path: Path, cache_dir: Path, source_dir: Path | None, base_url: str | None,
         timeout: float, log=print) -> int:
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        tasks = manifest["tasks"]
    except (OSError, ValueError, KeyError) as exc:
        raise FetchError(EXIT_USAGE, f"cannot read manifest {manifest_path}: {exc}") from exc
    if source_dir is not None and not source_dir.is_dir():
        raise FetchError(EXIT_MISSING, f"--source-dir {source_dir} does not exist or is not a directory.")
    if base_url is None:
        commit = manifest.get("provenance", {}).get("upstream_commit") or "main"
        base_url = f"{RAW_URL}/{commit}"

    done: dict[str, str] = {}
    for task in tasks:
        rel = f"data/{task['language_dir']}/{task['spreadsheet_list'][0].removeprefix('./')}"
        if rel in done:
            continue
        dest = cache_dir / rel
        expected = task["workbook_sha256"]
        if dest.is_file() and sha256_hex(dest.read_bytes()) == expected:
            done[rel] = "cached"
            continue
        if source_dir is not None:
            check_source_row(source_dir, task)
            data = read_source_dir(source_dir, rel)
        else:
            data = read_url(base_url, rel, timeout)
        check_workbook(data, expected, rel)
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(dest.name + ".part")
        tmp.write_bytes(data)
        os.replace(tmp, dest)
        done[rel] = "imported" if source_dir is not None else "downloaded"
        log(f"{done[rel]}: {rel}")
    counts = {k: sum(v == k for v in done.values()) for k in ("cached", "imported", "downloaded")}
    log(f"ok: {len(done)} workbook(s) verified in {cache_dir} ({counts['downloaded']} downloaded, "
        f"{counts['imported']} imported, {counts['cached']} already cached)")
    return EXIT_OK


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    ap.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE)
    ap.add_argument("--source-dir", type=Path, help="local jasonNLP/MiMoTable checkout (no network)")
    ap.add_argument("--base-url", help=f"override upstream raw URL (default {RAW_URL}/<pinned commit>)")
    ap.add_argument("--timeout", type=float, default=20.0)
    args = ap.parse_args(argv)
    try:
        return sync(args.manifest, args.cache_dir, args.source_dir, args.base_url, args.timeout)
    except FetchError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return exc.code


if __name__ == "__main__":
    sys.exit(main())
