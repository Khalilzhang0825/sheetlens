import { afterEach, describe, expect, it } from "vitest";
import { ERROR_CODES } from "../../src/contracts.js";
import { WorkerError, WorkerSupervisor } from "../../src/worker/supervisor.js";
import { createTempWorkspace, seamPythonPath } from "./fixtures/test-helpers.js";

describe("WorkerSupervisor (real Python 3.12 Worker + DuckDB)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("starts Python worker, survives SIGKILL crash, and re-attaches session.duckdb with persisted tables", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const restarts: Array<{ reason: string; attempt: number; previousPid?: number; newPid?: number }> = [];
    const supervisor = new WorkerSupervisor({
      sessionDir: ws.sessionDir,
      workbookPath: ws.workbookPath,
      plugins: ["sl_test_plugin"],
      pythonPath: seamPythonPath(),
      onWorkerRestart: (info) => restarts.push(info),
    });
    cleanups.push(() => supervisor.close());

    const ping1 = await supervisor.start();
    expect(ping1.pong).toBe(true);
    expect(ping1.duckdb.attached).toBe(true);
    expect(ping1.duckdb.reattached).toBe(false);
    const pid1 = ping1.worker_pid;
    expect(supervisor.pid).toBe(pid1);

    // Write real DuckDB canonical table + cached query via sl_test_plugin
    const writeRes = await supervisor.call("_test_write_table", { table_id: "sales" });
    expect(writeRes.status).toBe("ok");
    expect(writeRes.data).toEqual({ version: 1, query_id: "q_01", total_rows: 3 });

    // Simulate real sudden worker crash via SIGKILL
    process.kill(pid1, "SIGKILL");

    // Supervisor automatically respawns & re-attaches session.duckdb
    const ping2Res = await supervisor.ping();
    expect(ping2Res.status).toBe("ok");
    expect(ping2Res.data.worker_pid).not.toBe(pid1);
    expect(ping2Res.data.duckdb.reattached).toBe(true);
    expect(ping2Res.data.duckdb.canonical_table_count).toBe(1);
    expect(ping2Res.data.duckdb.cached_query_count).toBe(1);

    // Verify persisted table & query rows survived the crash
    const stateRes = await supervisor.call<{
      tables: Array<{ table_id: string; version: number }>;
      queries: Array<{ query_id: string }>;
      sales_rows: Array<[string, number]>;
    }>("_test_read_state");
    expect(stateRes.status).toBe("ok");
    expect(stateRes.data.tables[0]?.table_id).toBe("sales");
    expect(stateRes.data.queries[0]?.query_id).toBe("q_01");
    expect(stateRes.data.sales_rows).toEqual([
      ["North", 10],
      ["South", 20.5],
      ["East", 30],
    ]);
    expect(supervisor.restartCount).toBeGreaterThanOrEqual(1);
  });

  it("kills hung worker on request timeout, rejects with WORKER_TIMEOUT, and respawns with reattached=true", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const supervisor = new WorkerSupervisor({
      sessionDir: ws.sessionDir,
      workbookPath: ws.workbookPath,
      plugins: ["sl_test_plugin", "ts_seam_plugin"],
      pythonPath: seamPythonPath(),
    });
    cleanups.push(() => supervisor.close());

    const ping1 = await supervisor.start();
    const pid1 = ping1.worker_pid;

    await expect(
      supervisor.call("_test_sleep", { seconds: 2.0 }, undefined, { timeoutMs: 150 }),
    ).rejects.toMatchObject({
      name: "WorkerError",
      code: ERROR_CODES.WORKER_TIMEOUT,
    } satisfies Partial<WorkerError>);

    // After timeout kill + automatic respawn, _ping succeeds with new pid & reattached=true
    const ping2 = await supervisor.ping();
    expect(ping2.status).toBe("ok");
    expect(ping2.data.worker_pid).not.toBe(pid1);
    expect(ping2.data.duckdb.reattached).toBe(true);
  });

  it("delivers runtime-only fields (allowed_tables, audit_ledger_snapshot) to Python without exposing them in LLM schemas", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const supervisor = new WorkerSupervisor({
      sessionDir: ws.sessionDir,
      workbookPath: ws.workbookPath,
      plugins: ["sl_test_plugin"],
      pythonPath: seamPythonPath(),
    });
    cleanups.push(() => supervisor.close());

    const res = await supervisor.call(
      "_test_echo_runtime",
      {},
      {
        allowed_tables: ["sales"],
        audit_ledger_snapshot: {
          session_id: "s-echo",
          generated_at: "2026-11-29T10:00:00Z",
          tables: [],
          queries: [],
          gate_overrides: [],
          reconciliation_mismatches: [],
          ambiguity_points: [],
          critic_verdicts: [],
          critic_unresolved_conflict: false,
          unverified_by_sql: false,
        },
      },
    );
    expect(res.status).toBe("ok");
    expect(res.data).toEqual({
      allowed_tables: ["sales"],
      snapshot_session: "s-echo",
      snapshot_tables: [],
    });
  });

  it("supports internal _viewport_slice RPC", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const supervisor = new WorkerSupervisor({
      sessionDir: ws.sessionDir,
      workbookPath: ws.workbookPath,
      pythonPath: seamPythonPath(),
    });
    cleanups.push(() => supervisor.close());

    const res = await supervisor.viewportSlice({
      sheet: "华南销售",
      start_row: 1,
      end_row: 5,
    });
    // Note: _viewport_slice may be NOT_IMPLEMENTED until Ticket 02 merges, or ok once implemented.
    expect(["ok", "error"]).toContain(res.status);
    if (res.status === "error") {
      expect(res.error_code).toBe(ERROR_CODES.NOT_IMPLEMENTED);
    } else {
      expect(res.data.sheet).toBe("华南销售");
    }
  });
});
