"""Pluggable one-tool-per-module registry.

Each tool lives in its own module under ``sheetlens_engine/tools/`` and
registers itself at import time::

    from sheetlens_engine.registry import tool
    from sheetlens_engine.contracts import PeekRegionParams
    from sheetlens_engine.envelope import ok

    @tool("peek_region")
    def peek_region(params: PeekRegionParams, ctx, runtime):
        return ok({...})

Every module in the ``sheetlens_engine.tools`` package is auto-imported on first
dispatch, so adding a tool never requires editing a shared file. Extra modules
(e.g. test plugins) can be loaded with :func:`load_plugins` or the worker's
``--plugin`` flag.

Handler contract: ``handler(params: <RequestModel>, ctx: SessionContext,
runtime: RuntimeContext) -> ToolEnvelope | dict``. Raise
:class:`~sheetlens_engine.errors.EngineError` for structured errors. When a
handler returns ``status="ok"``, ``data`` is validated against the tool's
``RESPONSE_DATA_MODELS`` entry (violations become ``CONTRACT_VIOLATION``).
"""

from __future__ import annotations

import importlib
import json
import pkgutil
import sys
import threading
import traceback
from dataclasses import dataclass
from typing import Any, Callable

from pydantic import BaseModel, ValidationError

from . import envelope as env
from .contracts import (
    INTERNAL_RPCS,
    REQUEST_MODELS,
    RESPONSE_DATA_MODELS,
    RUNTIME_ONLY_TOOLS,
    ErrorCode,
    RuntimeContext,
    ToolEnvelope,
)
from .errors import EngineError

Handler = Callable[[Any, Any, RuntimeContext], "ToolEnvelope | dict[str, Any]"]


@dataclass(frozen=True)
class ToolSpec:
    name: str
    handler: Handler
    params_model: type[BaseModel]
    data_model: type[BaseModel] | None
    internal: bool


_REGISTRY: dict[str, ToolSpec] = {}
_LOCK = threading.RLock()
_BUILTINS_LOADED = False


def register(
    name: str,
    handler: Handler,
    *,
    params_model: type[BaseModel] | None = None,
    data_model: type[BaseModel] | None = None,
    internal: bool | None = None,
) -> ToolSpec:
    """Register ``handler`` under ``name``.

    Contract tools (the 7 primitives + internal RPCs) take their params/data
    models from ``contracts``; non-contract tools (plugins) must be internal
    (``_``-prefixed) and pass ``params_model`` explicitly.
    """
    with _LOCK:
        if name in REQUEST_MODELS:
            if params_model is not None and params_model is not REQUEST_MODELS[name]:
                raise ValueError(f"{name} is a frozen contract tool; its params model comes from contracts.py")
            params_model = REQUEST_MODELS[name]
            data_model = RESPONSE_DATA_MODELS.get(name)
            is_internal = name in INTERNAL_RPCS
        else:
            if not name.startswith("_"):
                raise ValueError(f"non-contract tool {name!r} must be internal ('_' prefix); add it to contracts.py first")
            if params_model is None:
                raise ValueError(f"non-contract tool {name!r} requires params_model")
            is_internal = True
        if internal is not None and internal != is_internal:
            raise ValueError(f"{name}: internal={internal} conflicts with the contract catalogue")
        existing = _REGISTRY.get(name)
        if existing is not None and existing.handler is not handler:
            raise ValueError(f"tool {name!r} is already registered by {existing.handler.__module__}")
        spec = ToolSpec(name, handler, params_model, data_model, is_internal)
        _REGISTRY[name] = spec
        return spec


def tool(
    name: str,
    *,
    params_model: type[BaseModel] | None = None,
    data_model: type[BaseModel] | None = None,
) -> Callable[[Handler], Handler]:
    """Decorator form of :func:`register`."""

    def deco(fn: Handler) -> Handler:
        register(name, fn, params_model=params_model, data_model=data_model)
        return fn

    return deco


def load_builtin_tools() -> None:
    global _BUILTINS_LOADED
    with _LOCK:
        if _BUILTINS_LOADED:
            return
        from . import tools as tools_pkg

        for mod in sorted(pkgutil.iter_modules(tools_pkg.__path__), key=lambda m: m.name):
            importlib.import_module(f"{tools_pkg.__name__}.{mod.name}")
        _BUILTINS_LOADED = True


def load_plugins(module_names: list[str]) -> None:
    for name in module_names:
        importlib.import_module(name)


def get_tool(name: str) -> ToolSpec | None:
    load_builtin_tools()
    return _REGISTRY.get(name)


def registered_tools() -> list[str]:
    load_builtin_tools()
    return sorted(_REGISTRY)


def _validation_details(exc: ValidationError) -> list[dict[str, Any]]:
    return json.loads(exc.json(include_url=False))


def dispatch(method: str, params: dict[str, Any] | None, ctx: Any, runtime: RuntimeContext | None = None) -> ToolEnvelope:
    """Validate params, run the handler and return a contract-valid envelope (never raises)."""
    load_builtin_tools()
    runtime = runtime or RuntimeContext()
    spec = _REGISTRY.get(method)
    if spec is None:
        if method in RUNTIME_ONLY_TOOLS:
            return env.error(ErrorCode.RUNTIME_ONLY_TOOL, f"{method} is executed by the TS runtime ClarificationHandler, not the Python worker")
        if method in REQUEST_MODELS:
            return env.error(ErrorCode.NOT_IMPLEMENTED, f"{method} is part of the contract but not implemented in this engine build")
        return env.error(ErrorCode.UNKNOWN_METHOD, f"unknown method {method!r}", data={"registered_tools": sorted(_REGISTRY)})

    try:
        parsed = spec.params_model.model_validate(params or {})
    except ValidationError as exc:
        return env.error(ErrorCode.INVALID_PARAMS, f"invalid params for {method}", data={"errors": _validation_details(exc)})

    try:
        result = spec.handler(parsed, ctx, runtime)
        envelope = result if isinstance(result, ToolEnvelope) else ToolEnvelope.model_validate(result)
    except EngineError as exc:
        return env.error(exc.error_code, exc.message, data=exc.data, next_actions=exc.next_actions)
    except ValidationError as exc:
        return env.error(ErrorCode.CONTRACT_VIOLATION, f"{method} returned an invalid envelope", data={"errors": _validation_details(exc)})
    except Exception as exc:  # noqa: BLE001 - worker must never crash on a tool bug
        traceback.print_exc(file=sys.stderr)
        return env.error(ErrorCode.INTERNAL_ERROR, f"{type(exc).__name__}: {exc}")

    if envelope.status == "ok" and spec.data_model is not None:
        try:
            spec.data_model.model_validate(envelope.data)
        except ValidationError as exc:
            return env.error(
                ErrorCode.CONTRACT_VIOLATION,
                f"{method} returned data that violates {spec.data_model.__name__}",
                data={"errors": _validation_details(exc)},
            )
    return envelope
