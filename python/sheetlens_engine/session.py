"""Session context shared by every tool handler within one worker process."""

from __future__ import annotations

from pathlib import Path

from .contracts import ErrorCode
from .errors import EngineError
from .reader import WorkbookData, load_workbook
from .session_db import SessionDB


class SessionContext:
    """Holds the session working dir, lazily-opened DuckDB and cached parsed workbook.

    The parsed workbook is cached and transparently reloaded when the source
    file's mtime/size change. The DuckDB connection is opened on first use so
    a cheap ``_ping`` can report ``attached=false`` before any tool touched it.
    """

    def __init__(self, session_dir: str | Path, workbook_path: str | Path | None = None) -> None:
        self.session_dir = Path(session_dir).resolve()
        self.session_dir.mkdir(parents=True, exist_ok=True)
        self.workbook_path = Path(workbook_path).resolve() if workbook_path else None
        self._db: SessionDB | None = None
        self._workbook: WorkbookData | None = None
        self._workbook_sig: tuple[int, int] | None = None

    @property
    def db(self) -> SessionDB:
        if self._db is None:
            self._db = SessionDB(self.session_dir)
        return self._db

    @property
    def db_attached(self) -> bool:
        return self._db is not None

    @property
    def workbook_loaded(self) -> bool:
        return self._workbook is not None

    def workbook(self) -> WorkbookData:
        if self.workbook_path is None:
            raise EngineError(ErrorCode.NO_WORKBOOK, "no workbook is attached to this session (start worker with --workbook)")
        try:
            st = self.workbook_path.stat()
        except FileNotFoundError as exc:
            raise EngineError(ErrorCode.WORKBOOK_NOT_FOUND, f"workbook not found: {self.workbook_path}") from exc
        sig = (st.st_mtime_ns, st.st_size)
        if self._workbook is None or self._workbook_sig != sig:
            self._workbook = load_workbook(self.workbook_path)
            self._workbook_sig = sig
        return self._workbook

    def close(self) -> None:
        if self._db is not None:
            self._db.close()
            self._db = None

    def __enter__(self) -> "SessionContext":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()
