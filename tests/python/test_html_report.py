"""Tests for Ticket 08: handle-bound offline HTML ``Evidence Report`` deliverable."""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

import openpyxl
import pytest

from sheetlens_engine.contracts import ErrorCode, ToolEnvelope
from sheetlens_engine.html_report import (
    ERROR_COLUMN_NOT_FOUND,
    ERROR_INVALID_TEMPLATE_SLOT,
    ERROR_ROW_OUT_OF_RANGE,
    OKABE_ITO_PALETTE,
)
from sheetlens_engine.session import SessionContext
from sheetlens_engine.worker import handle_request


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _call(
    ctx: SessionContext,
    method: str,
    params: dict | None = None,
    runtime: dict | None = None,
) -> dict:
    req: dict = {"id": 1, "method": method, "params": params or {}}
    if runtime is not None:
        req["runtime"] = runtime
    frame = handle_request(req, ctx)
    ToolEnvelope.model_validate(frame["result"])
    return frame["result"]


def _build_report_fixture(path: Path) -> Path:
    """Workbook with 24 regional monthly detail rows (>20 for group_compressed) + subtotals + grand total."""
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "RegionalSales"
    ws.append(["区域", "门店", "月份", "收入", "成本", "毛利"])
    rows = [
        # 华东: 8 detail rows (sum 收入=1800, 成本=1080, 毛利=720)
        ("华东", "上海旗舰店", "2024-07", 400, 240, 160),
        ("华东", "杭州西湖店", "2024-08", 350, 210, 140),
        ("华东", "南京新街口店", "2024-07", 200, 120, 80),
        ("华东", "苏州中心店", "2024-08", 200, 120, 80),
        ("华东", "宁波天一店", "2024-09", 180, 108, 72),
        ("华东", "无锡恒隆店", "2024-09", 170, 102, 68),
        ("华东", "合肥政务店", "2024-10", 150, 90, 60),
        ("华东", "温州万象店", "2024-11", 150, 90, 60),
        ("华东小计", None, None, 1800, 1080, 720),
        # 华南: 8 detail rows (sum 收入=1750, 成本=1050, 毛利=700)
        ("华南", "广州天河店", "2024-07", 300, 180, 120),
        ("华南", "深圳南山店", "2024-09", 450, 270, 180),
        ("华南", "深圳福田店", "2024-08", 250, 150, 100),
        ("华南", "佛山千灯湖店", "2024-08", 150, 90, 60),
        ("华南", "东莞国贸店", "2024-09", 150, 90, 60),
        ("华南", "珠海拱北店", "2024-10", 150, 90, 60),
        ("华南", "厦门思明店", "2024-10", 150, 90, 60),
        ("华南", "福州东街口店", "2024-11", 150, 90, 60),
        ("华南小计", None, None, 1750, 1050, 700),
        # 华北: 8 detail rows (sum 收入=1450, 成本=870, 毛利=580)
        ("华北", "北京朝阳店", "2024-10", 250, 150, 100),
        ("华北", "北京海淀店", "2024-07", 200, 120, 80),
        ("华北", "天津和平店", "2024-08", 200, 120, 80),
        ("华北", "石家庄勒泰店", "2024-09", 180, 108, 72),
        ("华北", "太原茂业店", "2024-09", 170, 102, 68),
        ("华北", "济南泉城店", "2024-10", 150, 90, 60),
        ("华北", "青岛万象店", "2024-11", 150, 90, 60),
        ("华北", "沈阳太原街店", "2024-11", 150, 90, 60),
        ("总计", None, None, 5000, 3000, 2000),
    ]
    for r in rows:
        ws.append(list(r))
    wb.save(path)
    return path


@pytest.fixture
def report_xlsx(tmp_path: Path) -> Path:
    return _build_report_fixture(tmp_path / "regional_report.xlsx")


def _seed_queries(ctx: SessionContext) -> dict[str, dict]:
    """Normalize `RegionalSales` and execute 4 queries covering all 3 provenance tiers and chart shapes."""
    norm = _call(
        ctx,
        "normalize_region",
        {"sheet": "RegionalSales", "region_id": "RegionalSales!R1", "table_name": "sales"},
    )
    assert norm["status"] == "ok", norm

    # q_01: row_exact (detail rows with LIMIT 6 <= 20)
    q1 = _call(
        ctx,
        "query_canonical",
        {"sql": "SELECT 门店, 区域, 收入, 毛利 FROM sales ORDER BY 收入 DESC LIMIT 6"},
    )
    assert q1["status"] == "ok" and q1["data"]["query_id"] == "q_01"
    assert q1["data"]["provenance"]["granularity"] == "row_exact"

    # q_02: group_compressed (24 contributing rows > 20 grouped into 3 regions -> horizontal share bar)
    q2 = _call(
        ctx,
        "query_canonical",
        {
            "sql": (
                "SELECT 区域, SUM(收入) AS 区域收入, SUM(毛利) AS 区域毛利 "
                "FROM sales "
                "GROUP BY 区域 ORDER BY 区域收入 DESC"
            )
        },
    )
    assert q2["status"] == "ok" and q2["data"]["query_id"] == "q_02"
    assert q2["data"]["provenance"]["granularity"] == "group_compressed"

    # q_03: query_scoped (CTE overall totals + margin ratio)
    q3 = _call(
        ctx,
        "query_canonical",
        {
            "sql": (
                "WITH agg AS ("
                "  SELECT COUNT(*) AS store_count, SUM(收入) AS total_rev, SUM(毛利) AS total_profit "
                "  FROM sales"
                ") "
                "SELECT store_count, total_rev, total_profit, ROUND(total_profit * 1.0 / total_rev, 4) AS margin_rate "
                "FROM agg"
            )
        },
    )
    assert q3["status"] == "ok" and q3["data"]["query_id"] == "q_03"
    assert q3["data"]["provenance"]["granularity"] == "query_scoped"

    # q_04: 5 monthly periods (> 3 categories for vertical bar & line chart with incomplete trailing period)
    q4 = _call(
        ctx,
        "query_canonical",
        {"sql": "SELECT 月份, SUM(收入) AS 月收入 FROM sales GROUP BY 月份 ORDER BY 月份"},
    )
    assert q4["status"] == "ok" and q4["data"]["query_id"] == "q_04"

    return {"q_01": q1["data"], "q_02": q2["data"], "q_03": q3["data"], "q_04": q4["data"]}


# ---------------------------------------------------------------------------
# 1. End-to-End Handle Resolution, Provenance Badges, Honest SVGs & Offline Invariant
# ---------------------------------------------------------------------------


def test_html_report_resolves_handles_from_persisted_duckdb_and_renders_provenance_and_honest_svg(
    tmp_path: Path,
    report_xlsx: Path,
):
    before_hash = _sha256(report_xlsx)
    sess_dir = tmp_path / "sess_html"

    with SessionContext(sess_dir, report_xlsx) as ctx:
        _seed_queries(ctx)

    # Reopen SessionContext from disk to verify queries resolve strictly from persisted DuckDB cache
    with SessionContext(sess_dir, report_xlsx) as ctx2:
        res = _call(
            ctx2,
            "export_deliverable",
            {
                "format": "html_report",
                "output_name": "q3_evidence.html",
                "report_spec": {
                    "title": "2024下半年区域经营取证报告",
                    "subtitle": "Handle-Bound Verifiable Analysis",
                    "executive_summary_template": (
                        "本报告覆盖 {{q_03[0].store_count}} 家主力门店，累计核实总收入为 {{q_03[0].total_rev}} 元，"
                        "总毛利 {{q_03[0].total_profit}} 元；其中榜首门店 {{q_01[0].门店}} 单店贡献 {{q_01[0].收入}} 元。"
                    ),
                    "kpi_cards": [
                        {"label": "核实总收入", "query_id": "q_03", "row": 0, "column": "total_rev", "format": "currency"},
                        {"label": "综合毛利率", "query_id": "q_03", "row": 0, "column": "margin_rate", "format": "percent"},
                        {"label": "覆盖门店数", "query_id": "q_03", "row": 0, "column": "store_count"},
                    ],
                    "sections": [
                        {
                            "heading": "一、主力区域份额与门店明细",
                            "body_template": (
                                "主力三区中，{{q_02[0].区域}} 收入 {{q_02[0].区域收入}} 元，"
                                "{{q_02[2].区域}} 收入 {{q_02[2].区域收入}} 元。"
                            ),
                            "tables": [
                                {"title": "门店收入排行明细", "query_id": "q_01", "max_rows": 4},
                            ],
                            "charts": [
                                {
                                    "type": "bar",
                                    "title": "主力三区收入结构对比 (<=3类横向份额条)",
                                    "query_id": "q_02",
                                    "x_col": "区域",
                                    "y_col": "区域收入",
                                }
                            ],
                        },
                        {
                            "heading": "二、月度趋势与未完整周期披露",
                            "body_template": "11月最新监测收入为 {{q_04[4].月收入}} 元（当月尚未结账）。",
                            "charts": [
                                {
                                    "type": "bar",
                                    "title": "7-11月各月收入柱状图 (>3类零基线纵向柱)",
                                    "query_id": "q_04",
                                    "x_col": "月份",
                                    "y_col": "月收入",
                                },
                                {
                                    "type": "line",
                                    "title": "7-11月收入趋势折线图 (期末虚线)",
                                    "query_id": "q_04",
                                    "x_col": "月份",
                                    "y_col": "月收入",
                                    "incomplete_last_period": True,
                                },
                            ],
                        },
                    ],
                },
            },
        )
        assert res["status"] == "ok", res
        d = res["data"]
        assert d["format"] == "html_report"
        assert d["source_unmodified"] is True
        assert d["degraded_reason"] is None
        assert d["table_ids"] == ["sales"]

        html_path = Path(d["artifact_path"])
        assert html_path.exists()
        assert html_path.parent == (ctx2.session_dir / "deliverables").resolve()
        html_text = html_path.read_text(encoding="utf-8")

        # 1. Resolved KPI figures and narrative template slots present (no unrendered `{{` or `undefined`)
        assert "{{" not in html_text and "}}" not in html_text
        assert "undefined" not in html_text
        assert "¥5,000" in html_text
        assert "40%" in html_text
        assert "深圳南山店" in html_text
        assert 'data-raw-value="5000"' in html_text
        assert 'data-raw-value="450"' in html_text

        # 2. All 3 provenance tiers and excluded summary rows embedded as interactive badges & JSON catalog
        assert 'data-granularity="row_exact"' in html_text
        assert 'data-granularity="group_compressed"' in html_text
        assert 'data-granularity="query_scoped"' in html_text
        assert "RegionalSales!R10(group)" in html_text
        assert "RegionalSales!R19(group)" in html_text
        assert "RegionalSales!R28(total)" in html_text
        assert "window.showSheetLensProvenance(" in html_text

        m_json = re.search(r'<script id="sl-provenance-data" type="application/json">(.*?)</script>', html_text, re.S)
        assert m_json is not None
        catalog = json.loads(m_json.group(1))
        assert set(catalog.keys()) == {"q_01", "q_02", "q_03", "q_04"}
        assert catalog["q_01"]["provenance"]["granularity"] == "row_exact"
        assert catalog["q_02"]["provenance"]["granularity"] == "group_compressed"
        assert catalog["q_03"]["provenance"]["granularity"] == "query_scoped"

        # 3. Honest SVG chart invariants:
        # - Bar charts have data-y-min="0" and data-zero-baseline="true"
        assert 'data-chart-type="bar"' in html_text
        assert 'data-y-min="0"' in html_text
        assert 'data-zero-baseline="true"' in html_text
        # - <= 3 categories rendered as horizontal share bars; > 3 categories rendered as vertical bars
        assert 'data-bar-layout="horizontal_share"' in html_text
        assert 'data-bar-layout="vertical"' in html_text
        # - Line chart with incomplete_last_period=True has dashed final segment
        assert 'data-chart-type="line"' in html_text
        assert 'data-incomplete-last-period="true"' in html_text
        assert 'stroke-dasharray="6,4"' in html_text
        assert 'data-incomplete-segment="true"' in html_text
        # - Okabe-Ito colorblind-safe palette used, and zero polar pie charts (<path>)
        assert OKABE_ITO_PALETTE[0] in html_text
        assert OKABE_ITO_PALETTE[1] in html_text
        assert "<path" not in html_text.lower()

        # 4. 100% self-contained offline HTML: zero http:// or https:// external asset URLs
        assert "http://" not in html_text
        assert "https://" not in html_text

    assert _sha256(report_xlsx) == before_hash


# ---------------------------------------------------------------------------
# 2. Strict Error Rejection: Unknown query_id, Malformed Slots, Out-of-Range Row, Missing Column
# ---------------------------------------------------------------------------


def test_html_report_rejects_unknown_query_id_in_kpi_table_chart_or_narrative(
    tmp_path: Path,
    report_xlsx: Path,
):
    with SessionContext(tmp_path / "sess_err_qid", report_xlsx) as ctx:
        _seed_queries(ctx)

        # Unknown query_id in narrative template slot
        r1 = _call(
            ctx,
            "export_deliverable",
            {
                "format": "html_report",
                "report_spec": {
                    "title": "Bad Narrative",
                    "executive_summary_template": "Missing={{q_99[0].total_rev}}",
                    "kpi_cards": [],
                    "sections": [],
                },
            },
        )
        assert r1["status"] == "error" and r1["error_code"] == ErrorCode.UNKNOWN_QUERY_ID

        # Unknown query_id in KPI card
        r2 = _call(
            ctx,
            "export_deliverable",
            {
                "format": "html_report",
                "report_spec": {
                    "title": "Bad KPI",
                    "executive_summary_template": "Ok={{q_03[0].total_rev}}",
                    "kpi_cards": [{"label": "Ghost", "query_id": "q_88", "column": "total_rev"}],
                    "sections": [],
                },
            },
        )
        assert r2["status"] == "error" and r2["error_code"] == ErrorCode.UNKNOWN_QUERY_ID

        # Unknown query_id in chart
        r3 = _call(
            ctx,
            "export_deliverable",
            {
                "format": "html_report",
                "report_spec": {
                    "title": "Bad Chart",
                    "executive_summary_template": "Ok={{q_03[0].total_rev}}",
                    "kpi_cards": [],
                    "sections": [
                        {
                            "heading": "S1",
                            "body_template": "Body",
                            "charts": [{"type": "bar", "title": "C", "query_id": "q_77", "x_col": "a", "y_col": "b"}],
                        }
                    ],
                },
            },
        )
        assert r3["status"] == "error" and r3["error_code"] == ErrorCode.UNKNOWN_QUERY_ID


@pytest.mark.parametrize(
    "bad_template",
    [
        "Missing row index {{q_03.total_rev}}",
        "Raw array forbidden {{[100, 200, 300]}}",
        "Empty slot {{}}",
        "Negative row {{q_03[-1].total_rev}}",
        "Non-numeric row {{q_03[first].total_rev}}",
        "Unclosed slot {{q_03[0].total_rev",
        "Stray closing braces q_03[0].total_rev}}",
    ],
)
def test_html_report_rejects_malformed_template_slots(
    tmp_path: Path,
    report_xlsx: Path,
    bad_template: str,
):
    with SessionContext(tmp_path / "sess_malformed", report_xlsx) as ctx:
        _seed_queries(ctx)
        res = _call(
            ctx,
            "export_deliverable",
            {
                "format": "html_report",
                "report_spec": {
                    "title": "Malformed Slot Report",
                    "executive_summary_template": bad_template,
                    "kpi_cards": [],
                    "sections": [],
                },
            },
        )
        assert res["status"] == "error", res
        assert res["error_code"] == ERROR_INVALID_TEMPLATE_SLOT


def test_html_report_rejects_out_of_range_row_and_missing_column_and_pie_chart(
    tmp_path: Path,
    report_xlsx: Path,
):
    with SessionContext(tmp_path / "sess_bounds", report_xlsx) as ctx:
        _seed_queries(ctx)

        # Out-of-range row index in template slot (q_03 has only 1 row -> index 0)
        r_row = _call(
            ctx,
            "export_deliverable",
            {
                "format": "html_report",
                "report_spec": {
                    "title": "Row OOB",
                    "executive_summary_template": "Val={{q_03[5].total_rev}}",
                    "kpi_cards": [],
                    "sections": [],
                },
            },
        )
        assert r_row["status"] == "error" and r_row["error_code"] == ERROR_ROW_OUT_OF_RANGE

        # Out-of-range row index in KPI card
        r_kpi_row = _call(
            ctx,
            "export_deliverable",
            {
                "format": "html_report",
                "report_spec": {
                    "title": "KPI Row OOB",
                    "executive_summary_template": "Ok",
                    "kpi_cards": [{"label": "Rev", "query_id": "q_03", "row": 10, "column": "total_rev"}],
                    "sections": [],
                },
            },
        )
        assert r_kpi_row["status"] == "error" and r_kpi_row["error_code"] == ERROR_ROW_OUT_OF_RANGE

        # Missing column in template slot
        r_col = _call(
            ctx,
            "export_deliverable",
            {
                "format": "html_report",
                "report_spec": {
                    "title": "Missing Col",
                    "executive_summary_template": "Val={{q_03[0].no_such_col}}",
                    "kpi_cards": [],
                    "sections": [],
                },
            },
        )
        assert r_col["status"] == "error" and r_col["error_code"] == ERROR_COLUMN_NOT_FOUND

        # Missing column in chart y_col
        r_chart_col = _call(
            ctx,
            "export_deliverable",
            {
                "format": "html_report",
                "report_spec": {
                    "title": "Missing Chart Col",
                    "executive_summary_template": "Ok",
                    "kpi_cards": [],
                    "sections": [
                        {
                            "heading": "S",
                            "body_template": "Ok",
                            "charts": [
                                {"type": "bar", "title": "Bad", "query_id": "q_02", "x_col": "区域", "y_col": "不存在列"}
                            ],
                        }
                    ],
                },
            },
        )
        assert r_chart_col["status"] == "error" and r_chart_col["error_code"] == ERROR_COLUMN_NOT_FOUND

        # Polar pie chart is rejected by contract validation
        r_pie = _call(
            ctx,
            "export_deliverable",
            {
                "format": "html_report",
                "report_spec": {
                    "title": "Pie Forbidden",
                    "executive_summary_template": "Ok",
                    "kpi_cards": [],
                    "sections": [
                        {
                            "heading": "S",
                            "body_template": "Ok",
                            "charts": [
                                {"type": "pie", "title": "Pie", "query_id": "q_02", "x_col": "区域", "y_col": "区域收入"}
                            ],
                        }
                    ],
                },
            },
        )
        assert r_pie["status"] == "error" and r_pie["error_code"] == ErrorCode.INVALID_PARAMS


# ---------------------------------------------------------------------------
# 3. Mechanical Audit & Disclosures Panel from Runtime AuditLedgerSnapshot
# ---------------------------------------------------------------------------


def test_html_report_renders_mechanical_audit_panel_from_runtime_snapshot(
    tmp_path: Path,
    report_xlsx: Path,
):
    with SessionContext(tmp_path / "sess_audit_panel", report_xlsx) as ctx:
        _seed_queries(ctx)

        runtime_payload = {
            "allowed_tables": ["sales"],
            "audit_ledger_snapshot": {
                "session_id": "sess-html-audit-01",
                "generated_at": "2026-11-29T15:30:00Z",
                "tables": [
                    {
                        "table_id": "sales",
                        "table_name": "sales",
                        "version": 1,
                        "active": True,
                        "sheet": "RegionalSales",
                        "source_range": "A1:F10",
                        "status": "overridden",
                        "verification_basis": "mismatch",
                        "row_count": 6,
                        "gate_verdicts": [
                            {
                                "gate_id": "G2_SUMMARY_RECONCILIATION",
                                "verdict": "SOFT_BLOCK",
                                "message": "华南小计 discrepancy overridden after finance review",
                                "cells": ["RegionalSales!D7"],
                                "overridden": True,
                                "override_reason": "Approved by regional CFO memo #2024-09",
                            }
                        ],
                        "gate_overrides": [
                            {
                                "table_id": "sales",
                                "gate_id": "G2_SUMMARY_RECONCILIATION",
                                "reason": "Approved by regional CFO memo #2024-09",
                            }
                        ],
                        "table_traps": [
                            {
                                "kind": "trap",
                                "id": "TRAP_INCOMPLETE_TRAILING_PERIOD",
                                "severity": "WARN",
                                "message": "Trailing period 2024-11 has partial store coverage",
                                "cells": ["RegionalSales!C9"],
                            }
                        ],
                        "excluded_summary_rows": [
                            {"row": 4, "level": "group", "label": "华东小计"},
                            {"row": 7, "level": "group", "label": "华南小计"},
                            {"row": 10, "level": "total", "label": "总计"},
                        ],
                        "excluded_hidden_rows": [8],
                    }
                ],
                "queries": [
                    {
                        "query_id": "q_03",
                        "sql": "SELECT store_count, total_rev FROM sales",
                        "table_ids": ["sales"],
                        "provenance_granularity": "query_scoped",
                        "query_traps": [
                            {
                                "kind": "trap",
                                "id": "TRAP_SMALL_BASE",
                                "severity": "WARN",
                                "message": "Small base N=6 (< 30) on margin_rate",
                                "cells": [],
                            }
                        ],
                    }
                ],
                "gate_overrides": [
                    {
                        "table_id": "sales",
                        "gate_id": "G2_SUMMARY_RECONCILIATION",
                        "reason": "Approved by regional CFO memo #2024-09",
                    }
                ],
                "reconciliation_mismatches": [
                    {
                        "table_id": "sales",
                        "summary_row": 7,
                        "level": "group",
                        "column": "收入",
                        "recorded": 790.0,
                        "recomputed": 750.0,
                        "cells": ["RegionalSales!D7"],
                    }
                ],
                "ambiguity_points": [
                    {
                        "ambiguity_type": "metric_caliber",
                        "summary_with_findings": "Gross profit excludes inter-region rebate",
                        "options": [
                            {"id": "opt_detail", "label": "Detail sum", "impact": "750"},
                            {"id": "opt_header", "label": "Recorded subtotal", "impact": "790"},
                        ],
                        "default_option_id": "opt_detail",
                        "selected_option_id": "opt_detail",
                        "mode": "interactive",
                        "assumed": False,
                    }
                ],
                "critic_verdicts": [
                    {
                        "status": "FAIL",
                        "attempt": 1,
                        "findings": [
                            {
                                "kind": "claim_sql_mismatch",
                                "severity": "high",
                                "detail": "Initial draft cited unadjusted subtotal 790 instead of 750",
                                "evidence_query_id": "q_03",
                            }
                        ],
                    },
                    {
                        "status": "FAIL",
                        "attempt": 2,
                        "findings": [
                            {
                                "kind": "unexecuted_caliber",
                                "severity": "medium",
                                "detail": "Rebate adjustment SQL was not executed",
                                "evidence_query_id": "q_03",
                            }
                        ],
                    },
                ],
                "critic_unresolved_conflict": True,
                "unverified_by_sql": False,
            },
        }

        res = _call(
            ctx,
            "export_deliverable",
            {
                "format": "html_report",
                "output_name": "audit_disclosures.html",
                "report_spec": {
                    "title": "Audit Panel Verification",
                    "executive_summary_template": "Total revenue is {{q_03[0].total_rev}}.",
                    "kpi_cards": [{"label": "Revenue", "query_id": "q_03", "column": "total_rev"}],
                    "sections": [],
                },
            },
            runtime=runtime_payload,
        )
        assert res["status"] == "ok", res
        html_text = Path(res["data"]["artifact_path"]).read_text(encoding="utf-8")

        assert "sess-html-audit-01" in html_text
        assert "CRITIC_UNRESOLVED_CONFLICT" in html_text
        assert "Approved by regional CFO memo #2024-09" in html_text
        assert "TRAP_INCOMPLETE_TRAILING_PERIOD" in html_text
        assert "TRAP_SMALL_BASE" in html_text
        assert "RegionalSales!D7" in html_text
        assert "790.0" in html_text and "750.0" in html_text
        assert "Gross profit excludes inter-region rebate" in html_text
        assert "claim_sql_mismatch" in html_text
        assert "unexecuted_caliber" in html_text
