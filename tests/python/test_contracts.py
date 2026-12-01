from __future__ import annotations

import json
import subprocess

import pytest
from pydantic import ValidationError

from sheetlens_engine import contracts as c


def _all_keys(obj) -> set[str]:
    keys: set[str] = set()
    if isinstance(obj, dict):
        for k, v in obj.items():
            keys.add(k)
            keys |= _all_keys(v)
    elif isinstance(obj, list):
        for v in obj:
            keys |= _all_keys(v)
    return keys


def test_catalogue_covers_primitives_and_internal_rpcs():
    assert c.PRIMITIVE_TOOLS == (
        "inspect_workbook",
        "search_workbook",
        "peek_region",
        "normalize_region",
        "query_canonical",
        "export_deliverable",
        "transform_workbook",
        "request_clarification",
    )
    assert set(c.INTERNAL_RPCS) == {"_viewport_slice", "_ping"}
    for name in (*c.PRIMITIVE_TOOLS, *c.INTERNAL_RPCS):
        assert name in c.REQUEST_MODELS and name in c.RESPONSE_DATA_MODELS


def test_transform_workbook_contracts_validate_strictly():
    p = c.TransformWorkbookParams(
        output_filename="q3_summary.xlsx",
        write_mode="copy_augment",
        base_workbook_id="wb_01",
        python_script="import openpyxl\nwb = openpyxl.Workbook()\nwb.save(OUTPUT_PATH)\n",
        source_workbook_ids=["wb_01"],
        expected_checks=[
            {"name": "total_revenue", "sheet": "Summary", "cell": "B10", "sql": "SELECT SUM(revenue) FROM sales"}
        ],
        description="Q3 revenue summary with formulas",
    )
    assert p.write_mode == "copy_augment"
    assert p.expected_checks and p.expected_checks[0].tolerance == 1e-2

    with pytest.raises(ValidationError):
        c.TransformWorkbookParams(
            output_filename="bad.xlsx",
            write_mode="in_place_mutate",  # type: ignore[arg-type]
            python_script="pass",
            description="bad mode",
        )

    with pytest.raises(ValidationError):
        c.TransformExpectedCheck(name="empty_check", sheet="S", cell="A1")

    d = c.TransformWorkbookData(
        deliverable_path="/tmp/deliverables/q3_summary.xlsx",
        artifact_path="/tmp/deliverables/q3_summary.xlsx",
        filename="q3_summary.xlsx",
        description="Q3 revenue summary",
        write_mode_requested="copy_augment",
        write_mode_applied="copy_augment",
        base_workbook_id="wb_01",
        source_workbook_ids=["wb_01"],
        exported_tables=["sales"],
        post_write_gate={
            "status": "WARN",
            "checks": [],
            "failures": [],
            "warnings": [],
            "formula_cells_count": 3,
            "formula_errors_count": 0,
            "recalc_engine": "none",
        },
        recalc_status="static_only_uncached",
        workbook_diff={"status": "stub", "summary": "stub"},
        complex_object_disclosure=None,
        source_unmodified=True,
    )
    assert d.recalc_status == "static_only_uncached"
    assert d.source_unmodified is True


def test_envelope_shape_and_defaults():
    env = c.ToolEnvelope(status="ok")
    dumped = env.model_dump(mode="json")
    assert dumped == {
        "status": "ok",
        "error_code": None,
        "data": {},
        "gates_and_traps": [],
        "ledger_ref": {"table_id": None, "query_id": None, "artifact_path": None},
        "next_actions": [],
    }


def test_envelope_error_requires_code_and_rejects_unknown_status_and_keys():
    with pytest.raises(ValidationError):
        c.ToolEnvelope(status="error")
    with pytest.raises(ValidationError):
        c.ToolEnvelope(status="warn")
    with pytest.raises(ValidationError):
        c.ToolEnvelope(status="ok", surprise=1)


def test_contract_models_are_frozen():
    env = c.ToolEnvelope(status="ok")
    with pytest.raises(ValidationError):
        env.status = "error"  # type: ignore[misc]


def test_runtime_only_fields_never_appear_in_llm_parameter_schemas():
    schemas = c.tool_json_schemas()
    for name in c.PRIMITIVE_TOOLS:
        keys = _all_keys(schemas["tools"][name]["parameters"])
        assert "allowed_tables" not in keys and "audit_ledger_snapshot" not in keys, name
    runtime_keys = _all_keys(schemas["protocol"]["runtime"])
    assert {"allowed_tables", "audit_ledger_snapshot"} <= runtime_keys
    assert schemas["tools"]["request_clarification"]["runtime_only"] is True
    assert schemas["tools"]["_ping"]["internal"] is True


def test_normalize_region_params_rules():
    with pytest.raises(ValidationError):
        c.NormalizeRegionParams(sheet="S", table_name="sales")  # neither region_id nor data_range
    with pytest.raises(ValidationError):
        c.NormalizeRegionParams(sheet="S", data_range="A1:B2", table_name="1bad name")
    p = c.NormalizeRegionParams(
        sheet="S",
        region_id="S!R1",
        table_name="sales_2024",
        header_rows=[2, 3],
        override_gates=[{"gate_id": c.GATE_STRUCTURE, "reason": "Header row 3 verified via peek_region"}],
        unpivot={"id_cols": ["store"], "value_cols": ["q1", "q2"], "var_name": "quarter", "val_name": "revenue"},
    )
    assert p.include_hidden_rows is False and p.summary_row_strategy == "auto"
    with pytest.raises(ValidationError):
        c.NormalizeRegionParams(sheet="S", region_id="R1", table_name="t", override_gates=[{"gate_id": "G1", "reason": ""}])


def test_request_clarification_default_must_be_an_option():
    opts = [{"id": "a", "label": "A", "impact": "x"}, {"id": "b", "label": "B", "impact": "y"}]
    c.RequestClarificationParams(ambiguity_type="scope", summary_with_findings="found 2 calibers", options=opts, default_option_id="a")
    with pytest.raises(ValidationError):
        c.RequestClarificationParams(ambiguity_type="scope", summary_with_findings="f", options=opts, default_option_id="z")
    with pytest.raises(ValidationError):
        c.RequestClarificationParams(ambiguity_type="scope", summary_with_findings="f", options=opts[:1], default_option_id="a")


def test_export_html_report_requires_spec_and_search_defaults():
    with pytest.raises(ValidationError):
        c.ExportDeliverableParams(format="html_report")
    c.ExportDeliverableParams(format="clean_csv", table_ids=["sales"])
    s = c.SearchWorkbookParams(query="天河")
    assert (s.mode, s.scope, s.limit) == ("substring", "all", 30)
    peek = c.PeekRegionParams(sheet="S", range="A1:F99")
    assert peek.max_rows == 25 and peek.include_hidden is True
    assert c.QueryCanonicalParams(sql="select 1").preview_limit == 25


def test_worker_request_accepts_audit_ledger_snapshot_in_runtime():
    req = c.WorkerRequest.model_validate(
        {
            "id": 7,
            "method": "export_deliverable",
            "params": {"format": "clean_xlsx"},
            "runtime": {
                "allowed_tables": ["sales"],
                "audit_ledger_snapshot": {
                    "session_id": "s1",
                    "generated_at": "2026-11-29T10:00:00Z",
                    "tables": [
                        {
                            "table_id": "sales",
                            "table_name": "sales",
                            "sheet": "S",
                            "source_range": "A3:E9",
                            "status": "overridden",
                            "verification_basis": "mismatch",
                            "gate_overrides": [{"table_id": "sales", "gate_id": "G2_SUMMARY_RECONCILIATION", "reason": "r"}],
                        }
                    ],
                    "unverified_by_sql": False,
                },
            },
        }
    )
    assert req.runtime and req.runtime.audit_ledger_snapshot
    assert req.runtime.audit_ledger_snapshot.tables[0].status == "overridden"


def test_typed_data_models_validate_realistic_payloads():
    c.QueryCanonicalData.model_validate(
        {
            "query_id": "q_01",
            "columns": [{"name": "region", "type": "VARCHAR"}],
            "total_rows": 1,
            "preview_rows": [{"region": "North"}],
            "truncated": False,
            "provenance": {
                "granularity": "group_compressed",
                "tables": ["sales"],
                "group_ranges": [{"table_id": "sales", "sheet": "S", "group_key": {"region": "North"}, "row_ranges": [[4, 9]]}],
                "excluded_summary_rows": [{"table_id": "sales", "sheet": "S", "row": 10, "level": "group"}],
            },
        }
    )
    with pytest.raises(ValidationError):
        c.QueryCanonicalData.model_validate({"query_id": "q_01"})


def test_contracts_cli_dumps_json_schemas(python_exe, worker_env):
    out = subprocess.run(
        [python_exe, "-m", "sheetlens_engine.contracts"], env=worker_env, capture_output=True, check=True, timeout=60
    ).stdout
    schemas = json.loads(out)
    assert set(schemas["tools"]) == {*c.PRIMITIVE_TOOLS, *c.INTERNAL_RPCS}
    env_props = schemas["protocol"]["envelope"]["properties"]
    assert set(env_props) == {"status", "error_code", "data", "gates_and_traps", "ledger_ref", "next_actions"}
