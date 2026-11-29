"""Engine exceptions that the dispatcher converts into ``status="error"`` envelopes."""

from __future__ import annotations

from typing import Any

from .contracts import ErrorCode, NextAction


class EngineError(Exception):
    """Raise from any tool handler to return a structured error envelope."""

    def __init__(
        self,
        error_code: str,
        message: str,
        *,
        next_actions: list[NextAction] | None = None,
        data: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.message = message
        self.next_actions = next_actions or []
        self.data = data or {}


class QueryTimeoutError(EngineError):
    def __init__(self, seconds: float) -> None:
        super().__init__(ErrorCode.QUERY_TIMEOUT, f"DuckDB query interrupted after {seconds:g}s timeout")
        self.seconds = seconds
