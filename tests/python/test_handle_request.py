"""Engine boundary seam: ``handle_request`` (identical contract to the NDJSON wire)."""

from __future__ import annotations

import os

import pytest

import sl_test_plugin  # noqa: F401  (registers internal test tools in-process)
from sheetlens_engine import registry
from sheetlens_engine.contracts import PRIMITIVE_TOOLS, RUNTIME_ONLY_TOOLS, PingParams, ToolEnvelope
from sheetlens_engine.session import SessionContext
from sheetlens_engine.worker import encode_frame, handle_line, handle_request


@pytest.fixture
def ctx(tmp_path, dirty_xlsx):
    c = SessionContext(tmp_path / "session", dirty_xlsx)
    yield c
    c.close()


def _result(frame):
    ToolEnvelope.model_validate(frame["result"])  # every response is contract-valid
    return frame["result"]


def test_ping_reports_session_and_duckdb_status(ctx):
    frame = handle_request({"id": "p1", "method": "_ping"}, ctx)
    assert frame["id"] == "p1"
    res = _result(frame)
    assert res["status"] == "ok" and res["error_code"] is None
    d = res["data"]
    assert d["pong"] is True and d["worker_pid"] == os.getpid()
    assert d["session_dir"] == str(ctx.session_dir)
    assert d["workbook_path"].endswith("dirty_sales.xlsx")
    assert d["workbook_loaded"] is False
    assert d["duckdb"]["attached"] is True and d["duckdb"]["reattached"] is False
    assert d["duckdb"]["path"].endswith("session.duckdb")
    assert d["duckdb"]["canonical_table_count"] == 0 and d["duckdb"]["cached_query_count"] == 0
    assert "_ping" in d["registered_tools"] and "_test_noisy" in d["registered_tools"]


def test_real_xlsx_through_handle_request(ctx):
    res = _result(handle_request({"id": 1, "method": "_test_workbook_digest", "params": {"sheet": "华南销售"}}, ctx))
    assert res["status"] == "ok"
    (sheet,) = res["data"]["sheets"]
    cells = sheet["cells"]
    assert cells["E7"]["formula_state"] == "uncached" and cells["E7"]["formula"] == "=C7-D7"
    assert cells["E8"] == {**cells["E8"], "formula_state": "error", "value": "#DIV/0!"}
    assert cells["E9"]["formula_state"] == "empty_string" and cells["E9"]["value"] == ""
    assert cells["A10"]["value"] == "2024-03-01" and cells["A10"]["data_type"] == "date"
    assert cells["B4"]["indent"] == 1 and cells["E10"]["number_format"] == "0.00%"
    assert sheet["hidden_rows"] == [6, 11] and sheet["filtered_rows"] == [6] and sheet["hidden_cols"] == [6]
    assert sheet["comments"] == {"A12": "备注：未审计"}
    # workbook is parsed once and cached for the session
    assert handle_request({"id": 2, "method": "_ping"}, ctx)["result"]["data"]["workbook_loaded"] is True


def test_real_csv_through_handle_request(tmp_path, utf8_csv):
    c = SessionContext(tmp_path / "s", utf8_csv)
    try:
        res = _result(handle_request({"id": 1, "method": "_test_workbook_digest"}, c))
        assert res["data"]["format"] == "csv"
        (sheet,) = res["data"]["sheets"]
        assert sheet["cells"]["A2"]["value"] == "000123" and sheet["cells"]["C2"]["value"] == 1200.5
        assert sheet["merged"] == [] and sheet["hidden_rows"] == []
    finally:
        c.close()


def test_unknown_method_and_runtime_only_tool(ctx):
    res = _result(handle_request({"id": 1, "method": "drop_everything"}, ctx))
    assert res["status"] == "error" and res["error_code"] == "UNKNOWN_METHOD"
    for name in RUNTIME_ONLY_TOOLS:
        res = _result(handle_request({"id": 2, "method": name, "params": {}}, ctx))
        assert res["error_code"] == "RUNTIME_ONLY_TOOL"


def test_unimplemented_contract_tools_return_not_implemented(ctx):
    pending = [t for t in PRIMITIVE_TOOLS if t not in RUNTIME_ONLY_TOOLS and registry.get_tool(t) is None]
    if not pending:
        pytest.skip("all primitives implemented")
    res = _result(handle_request({"id": 1, "method": pending[0], "params": {}}, ctx))
    assert res["error_code"] == "NOT_IMPLEMENTED"


def test_invalid_params_and_malformed_frames(ctx):
    res = _result(handle_request({"id": 1, "method": "_ping", "params": {"unexpected": True}}, ctx))
    assert res["error_code"] == "INVALID_PARAMS" and res["data"]["errors"]
    frame = handle_request({"id": 9, "params": {}}, ctx)
    assert frame["id"] == 9 and _result(frame)["error_code"] == "INVALID_REQUEST"
    frame = handle_request(["not", "an", "object"], ctx)
    assert frame["id"] is None and _result(frame)["error_code"] == "INVALID_REQUEST"
    frame = handle_line(b"{not json", ctx)
    assert frame["id"] is None and _result(frame)["error_code"] == "INVALID_JSON"
    frame = handle_request({"id": 3, "method": "_ping", "runtime": {"allowed_tables": "sales"}}, ctx)
    assert _result(frame)["error_code"] == "INVALID_REQUEST"


def test_handler_failures_become_structured_errors(ctx):
    res = _result(handle_request({"id": 1, "method": "_test_raise"}, ctx))
    assert res["error_code"] == "INTERNAL_ERROR" and "simulated tool bug" in res["data"]["message"]
    res = _result(handle_request({"id": 2, "method": "_test_engine_error"}, ctx))
    assert res["error_code"] == "UNKNOWN_TABLE"
    res = _result(handle_request({"id": 3, "method": "_test_workbook_digest", "params": {"sheet": "nope"}}, ctx))
    assert res["error_code"] == "SHEET_NOT_FOUND"


def test_response_data_contract_is_enforced(ctx):
    res = _result(handle_request({"id": 1, "method": "_test_bad_data"}, ctx))
    assert res["status"] == "error" and res["error_code"] == "CONTRACT_VIOLATION"
    res = _result(handle_request({"id": 2, "method": "_test_good_data"}, ctx))
    assert res["status"] == "ok" and res["data"] == {"answer": 42}


def test_runtime_only_fields_reach_handlers(ctx):
    req = {
        "id": 1,
        "method": "_test_echo_runtime",
        "runtime": {
            "allowed_tables": ["sales"],
            "audit_ledger_snapshot": {
                "session_id": "sess-1",
                "generated_at": "2026-11-29T10:00:00Z",
                "tables": [
                    {
                        "table_id": "sales",
                        "table_name": "sales",
                        "sheet": "S",
                        "source_range": "A1:B4",
                        "status": "query_ready",
                        "verification_basis": "no_source_checksum",
                    }
                ],
            },
        },
    }
    res = _result(handle_request(req, ctx))
    assert res["data"] == {"allowed_tables": ["sales"], "snapshot_session": "sess-1", "snapshot_tables": ["sales"]}


def test_missing_workbook_errors(tmp_path):
    no_wb = SessionContext(tmp_path / "a")
    gone = SessionContext(tmp_path / "b", tmp_path / "deleted.xlsx")
    try:
        assert _result(handle_request({"id": 1, "method": "_test_workbook_digest"}, no_wb))["error_code"] == "NO_WORKBOOK"
        assert _result(handle_request({"id": 1, "method": "_test_workbook_digest"}, gone))["error_code"] == "WORKBOOK_NOT_FOUND"
    finally:
        no_wb.close()
        gone.close()


def test_registry_guards_contract_and_duplicates():
    with pytest.raises(ValueError):
        registry.register("public_tool", lambda p, c, r: {}, params_model=PingParams)  # non-contract must be internal
    with pytest.raises(ValueError):
        registry.register("_ping", lambda p, c, r: {})  # already registered by tools/ping.py
    with pytest.raises(ValueError):
        registry.register("peek_region", lambda p, c, r: {}, params_model=PingParams)  # frozen params model
    assert registry.get_tool("_ping").internal is True


def test_encode_frame_is_strict_single_line_json():
    line = encode_frame({"id": 1, "result": {"status": "ok", "data": {"text": "多行\n文本"}}})
    assert line.endswith(b"\n") and line.count(b"\n") == 1
    bad = encode_frame({"id": 2, "result": {"status": "ok", "data": {"x": {1, 2}}}})
    assert b"INTERNAL_ERROR" in bad and bad.count(b"\n") == 1
