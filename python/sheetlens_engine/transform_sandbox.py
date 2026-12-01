"""Isolated short-lived child subprocess sandbox for ``transform_workbook``.

Security & isolation architecture (ADR-0004):
* Every script executes in a fresh short-lived child Python subprocess with
  ``start_new_session=True`` so wall-clock timeouts and memory limits kill the
  entire process group via ``os.killpg(..., SIGKILL)``.
* Host environment variables (API keys, cloud credentials, session tokens) are
  completely stripped; only a minimal allow-list plus ``SHEETLENS_CONTEXT_JSON``
  is passed.
* Before spawning, requested Canonical Tables are exported from session DuckDB
  via ``COPY ... TO ... (FORMAT PARQUET)`` into a per-call read-only staging
  directory so the child never contends for the parent's DuckDB file lock and
  never sees ``<session_dir>`` or sibling sessions.
* Source workbooks are copied read-only (``0o444``) into staging; original files
  are never exposed directly or mutated.
* Before any output file leaves staging, the parent verifies ``!os.path.islink``,
  ``os.path.realpath`` containment inside ``staging_dir/output``, and valid
  ``.xlsx`` ZIP magic bytes (``PK\\x03\\x04`` + OOXML manifest).
* Lightweight static AST hygiene runs before spawning strictly as
  defense-in-depth on top of OS process isolation (never as the sole boundary).
"""

from __future__ import annotations

import ast
import contextlib
import json
import os
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .contracts import ErrorCode, WriteMode
from .deliverables import INTERNAL_SRC_COLS, sanitize_output_filename
from .errors import EngineError
from .session import SessionContext
from .session_db import quote_ident

DEFAULT_TIMEOUT_SECONDS = 30.0
DEFAULT_CPU_LIMIT_SECONDS = 30
DEFAULT_LINUX_RLIMIT_AS_MB = 3072  # Permissive 3 GB virtual address cap on Linux
DEFAULT_MAX_RSS_MB = 1536
DEFAULT_MAX_OUTPUT_BYTES = 100 * 1024 * 1024  # 100 MB
MAX_CAPTURED_STREAM_CHARS = 32_768
XLSX_ZIP_MAGIC = b"PK\x03\x04"

FORBIDDEN_IMPORT_ROOTS: frozenset[str] = frozenset(
    {
        "subprocess",
        "socket",
        "ssl",
        "http",
        "urllib",
        "requests",
        "httpx",
        "aiohttp",
        "ftplib",
        "smtplib",
        "telnetlib",
        "xmlrpc",
        "ctypes",
        "cffi",
        "pty",
        "webbrowser",
        "pickle",
        "marshal",
        "importlib",
        "multiprocessing",
        "signal",
        "resource",
    }
)

FORBIDDEN_CALL_NAMES: frozenset[str] = frozenset(
    {
        "eval",
        "exec",
        "compile",
        "__import__",
        "breakpoint",
    }
)

FORBIDDEN_OS_ATTRS: frozenset[str] = frozenset(
    {
        "system",
        "popen",
        "fork",
        "forkpty",
        "kill",
        "killpg",
        "execl",
        "execle",
        "execlp",
        "execlpe",
        "execv",
        "execve",
        "execvp",
        "execvpe",
        "spawnl",
        "spawnle",
        "spawnlp",
        "spawnlpe",
        "spawnv",
        "spawnve",
        "spawnvp",
        "spawnvpe",
        "posix_spawn",
        "posix_spawnp",
    }
)


@dataclass
class SandboxResult:
    staging_dir: Path
    staged_output_path: Path
    safe_filename: str
    exported_tables: list[str]
    stdout: str
    stderr: str
    elapsed_s: float

    def cleanup(self) -> None:
        _force_rmtree(self.staging_dir)


def _force_rmtree(root: Path) -> None:
    if not root.exists() and not root.is_symlink():
        return
    with contextlib.suppress(OSError):
        for dirpath, dirnames, filenames in os.walk(root, topdown=True):
            with contextlib.suppress(OSError):
                os.chmod(dirpath, 0o700)
            for fn in filenames:
                p = os.path.join(dirpath, fn)
                if not os.path.islink(p):
                    with contextlib.suppress(OSError):
                        os.chmod(p, 0o600)
            for dn in dirnames:
                p = os.path.join(dirpath, dn)
                if not os.path.islink(p):
                    with contextlib.suppress(OSError):
                        os.chmod(p, 0o700)
    shutil.rmtree(root, ignore_errors=True)


# ---------------------------------------------------------------------------
# Lightweight static AST hygiene (defense-in-depth)
# ---------------------------------------------------------------------------


def validate_script_ast_hygiene(script: str) -> None:
    """Defense-in-depth static AST check before spawning the isolated child."""
    try:
        tree = ast.parse(script, filename="<transform_script>", mode="exec")
    except SyntaxError as exc:
        raise EngineError(
            ErrorCode.SANDBOX_SCRIPT_ERROR,
            f"python_script syntax error at line {exc.lineno}: {exc.msg}",
        ) from exc

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".", 1)[0]
                if root in FORBIDDEN_IMPORT_ROOTS:
                    raise EngineError(
                        ErrorCode.SANDBOX_VIOLATION,
                        f"disallowed import {alias.name!r} in transform_workbook script",
                    )
        elif isinstance(node, ast.ImportFrom):
            if node.module:
                root = node.module.split(".", 1)[0]
                if root in FORBIDDEN_IMPORT_ROOTS:
                    raise EngineError(
                        ErrorCode.SANDBOX_VIOLATION,
                        f"disallowed import from {node.module!r} in transform_workbook script",
                    )
        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name) and node.func.id in FORBIDDEN_CALL_NAMES:
                raise EngineError(
                    ErrorCode.SANDBOX_VIOLATION,
                    f"disallowed call {node.func.id}() in transform_workbook script",
                )
            if isinstance(node.func, ast.Attribute) and node.func.attr in FORBIDDEN_OS_ATTRS:
                raise EngineError(
                    ErrorCode.SANDBOX_VIOLATION,
                    f"disallowed process/system call '.{node.func.attr}()' in transform_workbook script",
                )


# ---------------------------------------------------------------------------
# Process-group RSS measurement & termination
# ---------------------------------------------------------------------------


def _kill_process_group(pid: int) -> None:
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        with contextlib.suppress(OSError):
            os.kill(pid, signal.SIGKILL)


def _measure_process_group_rss_mb(pid: int) -> float:
    """Best-effort total RSS (MB) for the child process group (Linux /proc or POSIX ps)."""
    if sys.platform.startswith("linux"):
        total_kb = 0
        with contextlib.suppress(OSError):
            proc_root = Path("/proc")
            for entry in proc_root.iterdir():
                if not entry.name.isdigit():
                    continue
                try:
                    stat_txt = (entry / "stat").read_text(encoding="utf-8")
                    # Format: pid (comm) state ppid pgrp ...
                    rparen = stat_txt.rfind(")")
                    if rparen < 0:
                        continue
                    fields = stat_txt[rparen + 2 :].split()
                    if len(fields) < 3:
                        continue
                    pgrp = int(fields[2])
                    if pgrp != pid:
                        continue
                    status_txt = (entry / "status").read_text(encoding="utf-8")
                    for line in status_txt.splitlines():
                        if line.startswith("VmRSS:"):
                            parts = line.split()
                            if len(parts) >= 2:
                                total_kb += int(parts[1])
                            break
                except OSError:
                    continue
            return total_kb / 1024.0

    # macOS / POSIX fallback via ps
    for cmd in (["ps", "-o", "rss=", "-g", str(pid)], ["ps", "-o", "rss=", "-p", str(pid)]):
        try:
            out = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=1.0,
                check=False,
            )
            if out.returncode == 0 and out.stdout.strip():
                total_kb = sum(int(tok) for tok in out.stdout.split() if tok.isdigit())
                if total_kb > 0:
                    return total_kb / 1024.0
        except Exception:
            continue
    return 0.0


# ---------------------------------------------------------------------------
# DuckDB Parquet staging export
# ---------------------------------------------------------------------------


def _export_tables_to_parquet(
    ctx: SessionContext,
    table_ids: list[str],
    tables_dir: Path,
) -> dict[str, str]:
    """Export requested Canonical Tables from session DuckDB to read-only Parquet files."""
    exported: dict[str, str] = {}
    if not table_ids:
        return exported

    db = ctx.db
    for tid in table_ids:
        if not db.table_exists(tid):
            raise EngineError(
                ErrorCode.UNKNOWN_TABLE,
                f"canonical table {tid!r} does not exist in session DuckDB",
            )
        desc_rows = db.execute(f"DESCRIBE {quote_ident(tid)}").fetchall()
        all_cols = [str(r[0]) for r in desc_rows]
        public_cols = [c for c in all_cols if c not in INTERNAL_SRC_COLS]
        select_expr = ", ".join(quote_ident(c) for c in public_cols) if public_cols else "*"
        pq_path = (tables_dir / f"{tid}.parquet").resolve()
        # Escape single quotes in file path for DuckDB COPY literal
        pq_sql_literal = str(pq_path).replace("'", "''")
        db.execute(f"COPY (SELECT {select_expr} FROM {quote_ident(tid)}) TO '{pq_sql_literal}' (FORMAT PARQUET)")
        os.chmod(pq_path, 0o444)
        exported[tid] = str(pq_path)
    return exported


# ---------------------------------------------------------------------------
# Post-execution artifact security validation
# ---------------------------------------------------------------------------


def verify_staged_xlsx_output(staging_dir: Path, output_path: Path, *, max_bytes: int = DEFAULT_MAX_OUTPUT_BYTES) -> None:
    """Enforce non-symlink, realpath containment, and .xlsx ZIP magic bytes."""
    output_dir = (staging_dir / "output").resolve()

    if not os.path.lexists(output_path):
        raise EngineError(
            ErrorCode.SANDBOX_SCRIPT_ERROR,
            f"transform_workbook script completed without writing output file at {output_path.name!r}",
        )

    # Check output_path itself and every parent up to staging_dir for symlinks
    cur = output_path
    while True:
        if os.path.islink(cur):
            raise EngineError(
                ErrorCode.SANDBOX_VIOLATION,
                f"output artifact path contains a forbidden symlink: {cur.name!r}",
            )
        if cur == staging_dir or cur.parent == cur:
            break
        cur = cur.parent

    real_out = Path(os.path.realpath(output_path))
    real_out_dir = Path(os.path.realpath(output_dir))
    try:
        real_out.relative_to(real_out_dir)
    except ValueError as exc:
        raise EngineError(
            ErrorCode.SANDBOX_VIOLATION,
            "output artifact escaped the isolated staging output directory",
        ) from exc

    if real_out.parent != real_out_dir or not real_out.is_file():
        raise EngineError(
            ErrorCode.SANDBOX_VIOLATION,
            "output artifact must be a regular file directly inside the staging output directory",
        )

    size = real_out.stat().st_size
    if size < 4:
        raise EngineError(
            ErrorCode.SANDBOX_VIOLATION,
            "output artifact is empty or truncated (missing .xlsx ZIP header)",
        )
    if size > max_bytes:
        raise EngineError(
            ErrorCode.SANDBOX_VIOLATION,
            f"output artifact exceeds maximum allowed size ({size} > {max_bytes} bytes)",
        )

    with real_out.open("rb") as fh:
        magic = fh.read(4)
    if magic != XLSX_ZIP_MAGIC:
        raise EngineError(
            ErrorCode.SANDBOX_VIOLATION,
            f"output artifact failed .xlsx ZIP magic byte check (got {magic!r}, expected {XLSX_ZIP_MAGIC!r})",
        )

    try:
        with zipfile.ZipFile(real_out, "r") as zf:
            names = set(zf.namelist())
            if "[Content_Types].xml" not in names or "xl/workbook.xml" not in names:
                raise EngineError(
                    ErrorCode.SANDBOX_VIOLATION,
                    "output ZIP archive is missing required OOXML entries ([Content_Types].xml / xl/workbook.xml)",
                )
    except zipfile.BadZipFile as exc:
        raise EngineError(
            ErrorCode.SANDBOX_VIOLATION,
            f"output artifact is not a valid .xlsx ZIP archive: {exc}",
        ) from exc


# ---------------------------------------------------------------------------
# Child runner wrapper & sandbox execution
# ---------------------------------------------------------------------------

_CHILD_RUNNER_SOURCE = """
import json
import os
import resource
import sys

def _apply_limits(cpu_limit_s: int, linux_as_mb: int) -> None:
    try:
        soft, hard = resource.getrlimit(resource.RLIMIT_CPU)
        cap = cpu_limit_s if hard == resource.RLIM_INFINITY else min(cpu_limit_s, hard)
        resource.setrlimit(resource.RLIMIT_CPU, (cap, cap))
    except (ValueError, OSError):
        pass
    if sys.platform.startswith("linux") and linux_as_mb > 0:
        try:
            limit_bytes = linux_as_mb * 1024 * 1024
            soft, hard = resource.getrlimit(resource.RLIMIT_AS)
            cap = limit_bytes if hard == resource.RLIM_INFINITY else min(limit_bytes, hard)
            resource.setrlimit(resource.RLIMIT_AS, (cap, cap))
        except (ValueError, OSError):
            pass

def main() -> None:
    ctx_path = os.environ["SHEETLENS_CONTEXT_JSON"]
    with open(ctx_path, "r", encoding="utf-8") as fh:
        ctx_data = json.load(fh)
    script_path = sys.argv[1]
    cpu_limit_s = int(sys.argv[2])
    linux_as_mb = int(sys.argv[3])
    _apply_limits(cpu_limit_s, linux_as_mb)

    with open(script_path, "r", encoding="utf-8") as fh:
        source = fh.read()
    code = compile(source, "<transform_script>", "exec")
    ns = {
        "__name__": "__main__",
        "__file__": script_path,
        "SHEETLENS_CONTEXT": ctx_data,
        "OUTPUT_PATH": ctx_data["output_path"],
        "BASE_COPY_PATH": ctx_data.get("base_copy_path"),
        "TABLES": dict(ctx_data.get("tables", {})),
        "SOURCES": dict(ctx_data.get("sources", {})),
        "WRITE_MODE": ctx_data.get("write_mode", "clean_rebuild"),
    }
    exec(code, ns, ns)

if __name__ == "__main__":
    main()
""".lstrip()


def _build_stripped_env(staging_dir: Path, context_json_path: Path) -> dict[str, str]:
    child_home = staging_dir / "home"
    child_tmp = staging_dir / "tmp"
    child_home.mkdir(exist_ok=True)
    child_tmp.mkdir(exist_ok=True)
    return {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(child_home),
        "TMPDIR": str(child_tmp),
        "TEMP": str(child_tmp),
        "TMP": str(child_tmp),
        "LANG": os.environ.get("LANG", "C.UTF-8"),
        "LC_ALL": os.environ.get("LC_ALL", "C.UTF-8"),
        "PYTHONNOUSERSITE": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONIOENCODING": "utf-8",
        "SHEETLENS_CONTEXT_JSON": str(context_json_path),
    }


def _resolve_float_env(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if not raw:
        return default
    try:
        val = float(raw)
        return val if val > 0 else default
    except ValueError:
        return default


def _resolve_int_env(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if not raw:
        return default
    try:
        val = int(raw)
        return val if val > 0 else default
    except ValueError:
        return default


def run_sandboxed_transform(
    *,
    ctx: SessionContext,
    python_script: str,
    output_filename: str,
    write_mode: WriteMode,
    base_workbook_path: Path | None,
    source_workbooks: dict[str, tuple[Path, str]],
    table_ids: list[str],
    description: str = "",
    timeout_s: float | None = None,
    cpu_limit_s: int | None = None,
    max_rss_mb: int | None = None,
    linux_rlimit_as_mb: int | None = None,
) -> SandboxResult:
    """Execute ``python_script`` inside an isolated short-lived child Python subprocess.

    The caller MUST invoke ``result.cleanup()`` once it has finished validating
    and moving ``result.staged_output_path`` out of the staging directory. On
    any raised exception, the staging directory is cleaned up automatically.
    """
    validate_script_ast_hygiene(python_script)

    eff_timeout_s = timeout_s if timeout_s is not None else _resolve_float_env(
        "SHEETLENS_TRANSFORM_TIMEOUT_S", DEFAULT_TIMEOUT_SECONDS
    )
    eff_cpu_s = cpu_limit_s if cpu_limit_s is not None else _resolve_int_env(
        "SHEETLENS_TRANSFORM_CPU_LIMIT_S", max(1, int(eff_timeout_s))
    )
    eff_max_rss_mb = max_rss_mb if max_rss_mb is not None else _resolve_int_env(
        "SHEETLENS_TRANSFORM_MAX_RSS_MB", DEFAULT_MAX_RSS_MB
    )
    eff_linux_as_mb = linux_rlimit_as_mb if linux_rlimit_as_mb is not None else _resolve_int_env(
        "SHEETLENS_TRANSFORM_RLIMIT_AS_MB", DEFAULT_LINUX_RLIMIT_AS_MB
    )

    safe_filename = sanitize_output_filename(output_filename, "derived_workbook", ".xlsx")
    staging_dir = Path(tempfile.mkdtemp(prefix="sl_transform_")).resolve()
    tables_dir = staging_dir / "tables"
    sources_dir = staging_dir / "sources"
    output_dir = staging_dir / "output"
    tables_dir.mkdir(mode=0o700)
    sources_dir.mkdir(mode=0o700)
    output_dir.mkdir(mode=0o700)

    try:
        # 1. Export Canonical Tables to Parquet (zero DuckDB lock contention in child)
        exported_tables_map = _export_tables_to_parquet(ctx, table_ids, tables_dir)
        os.chmod(tables_dir, 0o555)

        # 2. Copy read-only source workbooks into staging (no sibling session path exposure)
        staged_sources: dict[str, str] = {}
        source_filenames: dict[str, str] = {}
        for wb_id, (src_path, orig_name) in source_workbooks.items():
            ext = src_path.suffix.lower() or ".xlsx"
            dst = sources_dir / f"{wb_id}{ext}"
            shutil.copy2(src_path, dst)
            os.chmod(dst, 0o444)
            staged_sources[wb_id] = str(dst)
            source_filenames[wb_id] = orig_name
        os.chmod(sources_dir, 0o555)

        # 3. Prepare output_path (and base copy for copy_augment mode)
        staged_output_path = output_dir / safe_filename
        base_copy_path: str | None = None
        if write_mode == "copy_augment" and base_workbook_path is not None:
            shutil.copy2(base_workbook_path, staged_output_path)
            os.chmod(staged_output_path, 0o600)
            base_copy_path = str(staged_output_path)

        # 4. Write read-only context.json, _runner.py, and _user_script.py
        context_payload: dict[str, Any] = {
            "output_path": str(staged_output_path),
            "base_copy_path": base_copy_path,
            "write_mode": write_mode,
            "tables": exported_tables_map,
            "sources": staged_sources,
            "source_filenames": source_filenames,
            "description": description,
        }
        context_json_path = staging_dir / "context.json"
        context_json_path.write_text(json.dumps(context_payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.chmod(context_json_path, 0o444)

        runner_path = staging_dir / "_runner.py"
        runner_path.write_text(_CHILD_RUNNER_SOURCE, encoding="utf-8")
        os.chmod(runner_path, 0o444)

        user_script_path = staging_dir / "_user_script.py"
        user_script_path.write_text(python_script, encoding="utf-8")
        os.chmod(user_script_path, 0o444)

        safe_env = _build_stripped_env(staging_dir, context_json_path)

        stdout_file = staging_dir / "_stdout.log"
        stderr_file = staging_dir / "_stderr.log"

        start_ts = time.monotonic()
        with stdout_file.open("wb") as out_fh, stderr_file.open("wb") as err_fh:
            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-s",
                    str(runner_path),
                    str(user_script_path),
                    str(eff_cpu_s),
                    str(eff_linux_as_mb),
                ],
                cwd=str(staging_dir),
                env=safe_env,
                stdin=subprocess.DEVNULL,
                stdout=out_fh,
                stderr=err_fh,
                start_new_session=True,
            )

            timed_out = False
            mem_exceeded_mb: float | None = None
            try:
                poll_interval = 0.05
                next_rss_check = start_ts
                while True:
                    rc = proc.poll()
                    if rc is not None:
                        break
                    now = time.monotonic()
                    if now - start_ts > eff_timeout_s:
                        timed_out = True
                        _kill_process_group(proc.pid)
                        break
                    if eff_max_rss_mb > 0 and now >= next_rss_check:
                        rss_mb = _measure_process_group_rss_mb(proc.pid)
                        if rss_mb > eff_max_rss_mb:
                            mem_exceeded_mb = rss_mb
                            _kill_process_group(proc.pid)
                            break
                        next_rss_check = now + 0.08
                    time.sleep(poll_interval)
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    _kill_process_group(proc.pid)
                    proc.wait(timeout=2.0)
            finally:
                # Guarantee zero lingering processes in the child's process group
                _kill_process_group(proc.pid)

        elapsed_s = time.monotonic() - start_ts
        stdout_text = stdout_file.read_text(encoding="utf-8", errors="replace")[:MAX_CAPTURED_STREAM_CHARS]
        stderr_text = stderr_file.read_text(encoding="utf-8", errors="replace")[:MAX_CAPTURED_STREAM_CHARS]

        if timed_out:
            raise EngineError(
                ErrorCode.SANDBOX_TIMEOUT,
                f"transform_workbook script timed out after {eff_timeout_s:.1f}s (process group terminated)",
                data={"timeout_s": eff_timeout_s, "stdout": stdout_text, "stderr": stderr_text},
            )
        if mem_exceeded_mb is not None:
            raise EngineError(
                ErrorCode.SANDBOX_MEMORY_LIMIT,
                f"transform_workbook script exceeded RSS memory limit ({mem_exceeded_mb:.1f} MB > {eff_max_rss_mb} MB)",
                data={"rss_mb": round(mem_exceeded_mb, 1), "max_rss_mb": eff_max_rss_mb, "stderr": stderr_text},
            )

        # Check CPU limit SIGXCPU / exit codes
        if proc.returncode != 0:
            if proc.returncode == -signal.SIGXCPU:
                raise EngineError(
                    ErrorCode.SANDBOX_TIMEOUT,
                    f"transform_workbook script exceeded CPU time limit ({eff_cpu_s}s)",
                    data={"stdout": stdout_text, "stderr": stderr_text},
                )
            if proc.returncode in (-signal.SIGKILL, -signal.SIGSEGV) and "MemoryError" in stderr_text:
                raise EngineError(
                    ErrorCode.SANDBOX_MEMORY_LIMIT,
                    "transform_workbook script ran out of memory",
                    data={"stdout": stdout_text, "stderr": stderr_text},
                )
            err_tail = (stderr_text.strip() or stdout_text.strip() or f"exit code {proc.returncode}")[-1500:]
            raise EngineError(
                ErrorCode.SANDBOX_SCRIPT_ERROR,
                f"transform_workbook script failed (exit={proc.returncode}): {err_tail}",
                data={"returncode": proc.returncode, "stdout": stdout_text, "stderr": stderr_text},
            )

        # 5. Mandatory post-run security verification before artifact leaves staging
        verify_staged_xlsx_output(staging_dir, staged_output_path)

        return SandboxResult(
            staging_dir=staging_dir,
            staged_output_path=staged_output_path,
            safe_filename=safe_filename,
            exported_tables=list(exported_tables_map.keys()),
            stdout=stdout_text,
            stderr=stderr_text,
            elapsed_s=elapsed_s,
        )
    except Exception:
        _force_rmtree(staging_dir)
        raise
