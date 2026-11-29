"""SheetLens Python sheet engine.

Session-scoped persistent worker that executes deterministic spreadsheet I/O,
Verification Gates, Analytical Trap scans, DuckDB queries and deliverables on
behalf of the TypeScript Pi runtime. See ``contracts.py`` for the frozen wire
contract and ``worker.py`` for the stdio NDJSON protocol.
"""

ENGINE_VERSION = "0.1.0"
PROTOCOL_VERSION = "1"

__all__ = ["ENGINE_VERSION", "PROTOCOL_VERSION"]
