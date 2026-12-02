"""Session context shared by every tool handler within one worker process."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path

from .contracts import (
    ComplexObjects,
    ErrorCode,
    RecalcStatus,
    WorkbookEntryInfo,
    WorkbookFormat,
    WorkbookOverviewItem,
    WorkbookSourceKind,
)
from .errors import EngineError
from .reader import WorkbookData, enforce_file_size_limit, load_workbook
from .session_db import DB_FILENAME, SessionDB, WorkbookDBRecord

DEFAULT_WORKBOOK_ID = "wb_01"
_WB_ID_SEQ_RE = re.compile(r"^wb_(\d+)$")


def compute_file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _seq_from_workbook_id(workbook_id: str) -> int | None:
    m = _WB_ID_SEQ_RE.match(workbook_id)
    return int(m.group(1)) if m else None


@dataclass
class _WorkbookSlot:
    workbook_id: str
    seq: int
    path: Path
    filename: str
    source_kind: WorkbookSourceKind = "uploaded"
    recalc_status: RecalcStatus | None = None
    data: WorkbookData | None = None
    sig: tuple[int, int] | None = None
    entry: WorkbookEntryInfo | None = None
    max_upload_mb: float | None = None
    fast_path_row_threshold: int | None = None


class SessionContext:
    """Holds the session working dir, lazily-opened DuckDB, and multi-workbook workspace.

    Maintains 100% v1 single-workbook compatibility:
    * Passing ``workbook_path`` to ``__init__`` lazily registers ``wb_01`` without
      parsing the file or opening DuckDB until accessed.
    * Calling ``ctx.workbook()`` with no arguments resolves ``wb_01`` (or the first
      registered workbook if ``wb_01`` was removed).
    * Registered workbooks are persisted in ``_sl_workbooks`` inside ``session.duckdb``
      so worker restarts/crashes recover the entire multi-workbook workspace cleanly.
    """

    def __init__(self, session_dir: str | Path, workbook_path: str | Path | None = None) -> None:
        self.session_dir = Path(session_dir).resolve()
        self.session_dir.mkdir(parents=True, exist_ok=True)
        self.workbook_path = Path(workbook_path).resolve() if workbook_path else None
        self._db: SessionDB | None = None
        self._slots: dict[str, _WorkbookSlot] = {}
        self._hydrated_from_db = False

        if self.workbook_path is not None:
            self._slots[DEFAULT_WORKBOOK_ID] = _WorkbookSlot(
                workbook_id=DEFAULT_WORKBOOK_ID,
                seq=1,
                path=self.workbook_path,
                filename=self.workbook_path.name,
            )

    @property
    def db(self) -> SessionDB:
        if self._db is None:
            self._db = SessionDB(self.session_dir)
            self._hydrate_from_db()
        return self._db

    @property
    def db_attached(self) -> bool:
        return self._db is not None

    @property
    def workbook_loaded(self) -> bool:
        slot = self._slots.get(DEFAULT_WORKBOOK_ID)
        if slot is not None:
            return slot.data is not None
        return any(s.data is not None for s in self._slots.values())

    def _maybe_hydrate_existing_db(self) -> None:
        """If session.duckdb already exists on disk (e.g. post-restart), hydrate persisted workbooks."""
        if self._hydrated_from_db:
            return
        if self._db is not None:
            self._hydrate_from_db()
        elif (self.session_dir / DB_FILENAME).exists():
            _ = self.db  # opens DB and triggers _hydrate_from_db()

    def _hydrate_from_db(self) -> None:
        if self._hydrated_from_db or self._db is None:
            return
        self._hydrated_from_db = True
        for rec in self._db.list_workbooks():
            if rec.workbook_id in self._slots:
                slot = self._slots[rec.workbook_id]
                # Preserve original filename/source metadata if already present from startup arg
                if slot.entry is None and slot.path == Path(rec.path).resolve():
                    slot.filename = rec.filename
                    slot.source_kind = rec.source_kind  # type: ignore[assignment]
                    slot.recalc_status = rec.recalc_status  # type: ignore[assignment]
                    slot.entry = self._entry_from_db_record(rec)
                continue
            self._slots[rec.workbook_id] = _WorkbookSlot(
                workbook_id=rec.workbook_id,
                seq=rec.seq,
                path=Path(rec.path).resolve(),
                filename=rec.filename,
                source_kind=rec.source_kind,  # type: ignore[assignment]
                recalc_status=rec.recalc_status,  # type: ignore[assignment]
                entry=self._entry_from_db_record(rec),
            )

    @staticmethod
    def _entry_from_db_record(rec: WorkbookDBRecord) -> WorkbookEntryInfo:
        fmt: WorkbookFormat = "csv" if rec.format == "csv" else "xlsx"
        return WorkbookEntryInfo(
            workbook_id=rec.workbook_id,
            filename=rec.filename,
            path=rec.path,
            format=fmt,
            sha256=rec.sha256,
            sheet_names=list(rec.sheet_names),
            row_counts=dict(rec.row_counts),
            col_counts=dict(rec.col_counts),
            fast_path=bool(rec.fast_path),
            has_complex_objects=ComplexObjects.model_validate(rec.has_complex_objects),
            source_kind=rec.source_kind,  # type: ignore[assignment]
            recalc_status=rec.recalc_status,  # type: ignore[assignment]
            size_bytes=rec.size_bytes,
        )

    def _sync_slot_to_db(self, slot: _WorkbookSlot, entry: WorkbookEntryInfo) -> None:
        self.db.upsert_workbook(
            WorkbookDBRecord(
                workbook_id=entry.workbook_id,
                seq=slot.seq,
                filename=entry.filename,
                path=entry.path,
                format=entry.format,
                sha256=entry.sha256,
                sheet_names=list(entry.sheet_names),
                row_counts=dict(entry.row_counts),
                col_counts=dict(entry.col_counts),
                fast_path=entry.fast_path,
                has_complex_objects=entry.has_complex_objects.model_dump(mode="json"),
                source_kind=entry.source_kind,
                recalc_status=entry.recalc_status,
                size_bytes=entry.size_bytes,
            )
        )

    def _ensure_slot_loaded(self, slot: _WorkbookSlot, *, persist: bool = False) -> tuple[WorkbookData, WorkbookEntryInfo]:
        try:
            st = slot.path.stat()
        except FileNotFoundError as exc:
            raise EngineError(ErrorCode.WORKBOOK_NOT_FOUND, f"workbook not found: {slot.path}") from exc
        sig = (st.st_mtime_ns, st.st_size)
        if slot.data is None or slot.sig != sig:
            if slot.data is not None:
                slot.data.close()
            # Only pass db when fast-path might need it (reader opens/uses db lazily or uses session_db if provided)
            wb_data = load_workbook(
                slot.path,
                db=self._db if self._db is not None else None,
                db_factory=lambda: self.db,
                workbook_id=slot.workbook_id,
                max_upload_mb=slot.max_upload_mb,
                fast_path_row_threshold=slot.fast_path_row_threshold,
            )
            slot.data = wb_data
            slot.sig = sig
            fmt: WorkbookFormat = "csv" if wb_data.format == "csv" else "xlsx"
            slot.entry = WorkbookEntryInfo(
                workbook_id=slot.workbook_id,
                filename=slot.filename,
                path=str(slot.path),
                format=fmt,
                sha256=compute_file_sha256(slot.path),
                sheet_names=list(wb_data.sheet_names),
                row_counts={s.name: s.max_row for s in wb_data.sheets},
                col_counts={s.name: s.max_col for s in wb_data.sheets},
                fast_path=wb_data.fast_path,
                has_complex_objects=wb_data.complex_objects,
                source_kind=slot.source_kind,
                recalc_status=slot.recalc_status,
                size_bytes=st.st_size,
            )
            if persist or self._db is not None:
                self._sync_slot_to_db(slot, slot.entry)
        elif slot.entry is None:
            fmt = "csv" if slot.data.format == "csv" else "xlsx"
            slot.entry = WorkbookEntryInfo(
                workbook_id=slot.workbook_id,
                filename=slot.filename,
                path=str(slot.path),
                format=fmt,
                sha256=compute_file_sha256(slot.path),
                sheet_names=list(slot.data.sheet_names),
                row_counts={s.name: s.max_row for s in slot.data.sheets},
                col_counts={s.name: s.max_col for s in slot.data.sheets},
                fast_path=slot.data.fast_path,
                has_complex_objects=slot.data.complex_objects,
                source_kind=slot.source_kind,
                recalc_status=slot.recalc_status,
                size_bytes=st.st_size,
            )
            if persist or self._db is not None:
                self._sync_slot_to_db(slot, slot.entry)
        elif persist:
            self._sync_slot_to_db(slot, slot.entry)
        return slot.data, slot.entry

    def workbook_ids(self) -> list[str]:
        self._maybe_hydrate_existing_db()
        return [s.workbook_id for s in sorted(self._slots.values(), key=lambda x: (x.seq, x.workbook_id))]

    def has_multiple_workbooks(self) -> bool:
        return len(self.workbook_ids()) > 1

    def resolve_workbook_id(self, workbook_id: str | None = None) -> str:
        self._maybe_hydrate_existing_db()
        if workbook_id is None:
            if DEFAULT_WORKBOOK_ID in self._slots:
                return DEFAULT_WORKBOOK_ID
            ids = self.workbook_ids()
            if ids:
                return ids[0]
            raise EngineError(
                ErrorCode.NO_WORKBOOK,
                "no workbook is attached to this session (start worker with --workbook or call _add_workbook)",
            )
        if workbook_id not in self._slots:
            if not self._slots:
                raise EngineError(
                    ErrorCode.NO_WORKBOOK,
                    f"no workbook is attached to this session (requested {workbook_id!r})",
                )
            raise EngineError(
                ErrorCode.WORKBOOK_NOT_FOUND,
                f"workbook {workbook_id!r} not found in workspace; available: {self.workbook_ids()}",
            )
        return workbook_id

    def workbook(self, workbook_id: str | None = None) -> WorkbookData:
        wb_id = self.resolve_workbook_id(workbook_id)
        slot = self._slots[wb_id]
        data, _ = self._ensure_slot_loaded(slot)
        return data

    def workbook_entry(self, workbook_id: str | None = None) -> WorkbookEntryInfo:
        wb_id = self.resolve_workbook_id(workbook_id)
        slot = self._slots[wb_id]
        _, entry = self._ensure_slot_loaded(slot)
        return entry

    def register_workbook(
        self,
        path: str | Path,
        *,
        workbook_id: str | None = None,
        filename: str | None = None,
        source_kind: WorkbookSourceKind = "uploaded",
        recalc_status: RecalcStatus | None = None,
        max_upload_mb: float | None = None,
        fast_path_row_threshold: int | None = None,
    ) -> WorkbookEntryInfo:
        """Register a workbook in the active workspace and persist it in session.duckdb."""
        self._maybe_hydrate_existing_db()
        db = self.db  # ensure DuckDB is attached & hydrated before minting IDs

        # Ensure any pre-existing startup wb_01 is persisted first so seq stays consistent.
        if DEFAULT_WORKBOOK_ID in self._slots and db.get_workbook(DEFAULT_WORKBOOK_ID) is None:
            wb1_slot = self._slots[DEFAULT_WORKBOOK_ID]
            if wb1_slot.path.exists():
                self._ensure_slot_loaded(wb1_slot, persist=True)
            else:
                db.bump_workbook_seq(wb1_slot.seq)

        resolved = Path(path).resolve()
        if not resolved.exists():
            raise EngineError(ErrorCode.WORKBOOK_NOT_FOUND, f"workbook not found: {resolved}")
        enforce_file_size_limit(resolved, max_upload_mb=max_upload_mb)

        if workbook_id is not None:
            wb_id = workbook_id
            parsed_seq = _seq_from_workbook_id(wb_id)
            seq = parsed_seq if parsed_seq is not None else db.next_workbook_seq()
            db.bump_workbook_seq(seq)
        else:
            seq = db.next_workbook_seq()
            wb_id = f"wb_{seq:02d}"
            while wb_id in self._slots:
                seq = db.next_workbook_seq()
                wb_id = f"wb_{seq:02d}"

        display_name = filename or resolved.name
        slot = _WorkbookSlot(
            workbook_id=wb_id,
            seq=seq,
            path=resolved,
            filename=display_name,
            source_kind=source_kind,
            recalc_status=recalc_status,
            max_upload_mb=max_upload_mb,
            fast_path_row_threshold=fast_path_row_threshold,
        )
        # Load & validate before committing to _slots so failed loads never pollute workspace.
        _, entry = self._ensure_slot_loaded(slot, persist=True)
        self._slots[wb_id] = slot
        if self.workbook_path is None and wb_id == DEFAULT_WORKBOOK_ID:
            self.workbook_path = resolved
        return entry

    def remove_workbook(self, workbook_id: str) -> list[WorkbookEntryInfo]:
        self._maybe_hydrate_existing_db()
        if workbook_id not in self._slots:
            raise EngineError(
                ErrorCode.WORKBOOK_NOT_FOUND,
                f"workbook {workbook_id!r} not found in workspace; available: {self.workbook_ids()}",
            )
        slot = self._slots.pop(workbook_id)
        if slot.data is not None:
            slot.data.close()
        self.db.delete_workbook(workbook_id)
        return self.list_workbooks()

    def list_workbooks(self) -> list[WorkbookEntryInfo]:
        self._maybe_hydrate_existing_db()
        entries: list[WorkbookEntryInfo] = []
        for wb_id in self.workbook_ids():
            slot = self._slots[wb_id]
            if slot.entry is not None:
                entries.append(slot.entry)
            else:
                _, entry = self._ensure_slot_loaded(slot, persist=self._db is not None)
                entries.append(entry)
        return entries

    def workbooks_overview(self) -> list[WorkbookOverviewItem]:
        return [
            WorkbookOverviewItem(
                workbook_id=e.workbook_id,
                filename=e.filename,
                format=e.format,
                sha256=e.sha256,
                sheet_names=list(e.sheet_names),
                row_counts=dict(e.row_counts),
                col_counts=dict(e.col_counts),
                fast_path=e.fast_path,
                has_complex_objects=e.has_complex_objects,
                source_kind=e.source_kind,
                recalc_status=e.recalc_status,
            )
            for e in self.list_workbooks()
        ]

    def close(self) -> None:
        for slot in self._slots.values():
            if slot.data is not None:
                slot.data.close()
                slot.data = None
        if self._db is not None:
            self._db.close()
            self._db = None

    def __enter__(self) -> "SessionContext":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()
