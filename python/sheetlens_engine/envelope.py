"""Envelope construction helpers for tool handlers."""

from __future__ import annotations

from typing import Any, Iterable

from pydantic import BaseModel

from .contracts import GateTrapItem, LedgerRef, NextAction, Status, ToolEnvelope


def _data(data: BaseModel | dict[str, Any] | None) -> dict[str, Any]:
    if data is None:
        return {}
    if isinstance(data, BaseModel):
        return data.model_dump(mode="json")
    return dict(data)


def envelope(
    status: Status,
    data: BaseModel | dict[str, Any] | None = None,
    *,
    error_code: str | None = None,
    gates_and_traps: Iterable[GateTrapItem] = (),
    ledger_ref: LedgerRef | dict[str, Any] | None = None,
    next_actions: Iterable[NextAction] = (),
) -> ToolEnvelope:
    if isinstance(ledger_ref, dict):
        ledger_ref = LedgerRef(**ledger_ref)
    return ToolEnvelope(
        status=status,
        error_code=error_code,
        data=_data(data),
        gates_and_traps=list(gates_and_traps),
        ledger_ref=ledger_ref or LedgerRef(),
        next_actions=list(next_actions),
    )


def ok(data: BaseModel | dict[str, Any] | None = None, **kw: Any) -> ToolEnvelope:
    return envelope("ok", data, **kw)


def error(error_code: str, message: str, *, data: dict[str, Any] | None = None, next_actions: Iterable[NextAction] = ()) -> ToolEnvelope:
    payload = {"message": message, **(data or {})}
    return envelope("error", payload, error_code=error_code, next_actions=next_actions)
