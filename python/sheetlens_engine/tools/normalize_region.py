"""``normalize_region`` tool: canonicalize messy Table Regions into DuckDB Canonical Tables."""

from __future__ import annotations

from ..contracts import NormalizeRegionParams, RuntimeContext
from ..normalize import normalize_region_impl
from ..registry import tool
from ..session import SessionContext


@tool("normalize_region")
def normalize_region(params: NormalizeRegionParams, ctx: SessionContext, runtime: RuntimeContext):
    return normalize_region_impl(params, ctx)
