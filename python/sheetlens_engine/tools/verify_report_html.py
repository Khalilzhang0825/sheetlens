"""Internal worker RPC ``_verify_report_html`` for the scale-aware HTML Post-Write Gate.

Registered as an internal ``_``-prefixed RPC so ``PRIMITIVE_TOOLS`` parity in
``contracts.py`` remains 100% backwards-compatible with v1.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import Field

from ..contracts import RuntimeContext, StrictModel
from ..envelope import ok
from ..post_write_html import verify_report_html
from ..registry import tool
from ..session import SessionContext


class VerifyReportHtmlParams(StrictModel):
    html: str
    query_snapshots: list[dict[str, Any]] | None = None
    artifact_path: str | None = None
    run_visual_check: bool = True


class VerifyReportHtmlIssue(StrictModel):
    code: str
    severity: Literal["error", "warn"]
    message: str
    detail: str | None = None


class VerifyReportHtmlMetrics(StrictModel):
    bound_metric_count: int
    kpi_count: int
    unbound_kpi_count: int
    svg_count: int
    has_design_plan: bool
    has_print_css: bool
    has_audit_appendix: bool
    has_closing_html: bool
    external_url_count: int
    byte_length: int
    visual_check: str


class VerifyReportHtmlData(StrictModel):
    passed: bool
    status: Literal["PASS", "FAIL"]
    issues: list[VerifyReportHtmlIssue] = Field(default_factory=list)
    visual_check: str
    metrics: VerifyReportHtmlMetrics
    artifact_path: str | None = None


@tool(
    "_verify_report_html",
    params_model=VerifyReportHtmlParams,
    data_model=VerifyReportHtmlData,
)
def verify_report_html_rpc(
    params: VerifyReportHtmlParams,
    ctx: SessionContext,
    runtime: RuntimeContext,
):
    db = ctx.db if ctx.db_attached or (ctx.session_dir / "session.duckdb").exists() else None
    result = verify_report_html(
        params.html,
        db=db,
        query_snapshots=params.query_snapshots,
        artifact_path=params.artifact_path,
        run_visual_check=params.run_visual_check,
    )
    return ok(VerifyReportHtmlData.model_validate(result))
