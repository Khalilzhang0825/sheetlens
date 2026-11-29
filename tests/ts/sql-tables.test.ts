import { describe, expect, it } from "vitest";
import { extractReportQueryIds, extractSqlTables } from "../../src/runtime/sql-tables.js";

describe("CTE-aware SQL table extractor", () => {
  it("extracts base tables from simple SELECT, JOIN, and comma-join queries", () => {
    expect(extractSqlTables("SELECT * FROM sales")).toEqual(["sales"]);
    expect(
      extractSqlTables("SELECT a.id, b.val FROM orders a LEFT JOIN customers b ON a.cid = b.id"),
    ).toEqual(["orders", "customers"]);
    expect(extractSqlTables("SELECT * FROM t1, t2 WHERE t1.id = t2.id")).toEqual(["t1", "t2"]);
    expect(extractSqlTables('SELECT * FROM main."Sales_2024"')).toEqual(["Sales_2024"]);
  });

  it("never extracts CTE names declared in WITH ... AS (...) clauses", () => {
    const sql1 = `
      WITH monthly AS (
        SELECT region, SUM(amount) AS total
        FROM sales_clean
        GROUP BY region
      )
      SELECT * FROM monthly ORDER BY total DESC
    `;
    expect(extractSqlTables(sql1)).toEqual(["sales_clean"]);

    const sql2 = `
      WITH RECURSIVE
        base (id, parent_id) AS (SELECT id, parent_id FROM org_units),
        joined AS (
          SELECT b.id, r.rev
          FROM base b
          INNER JOIN region_rev r ON b.id = r.unit_id
        )
      SELECT * FROM joined
    `;
    expect(extractSqlTables(sql2)).toEqual(["org_units", "region_rev"]);
  });

  it("does not allow a non-recursive CTE to shadow a base table in its own body, while allowing recursive CTE self-references", () => {
    expect(extractSqlTables("WITH secret AS (SELECT * FROM secret) SELECT * FROM secret")).toEqual([
      "secret",
    ]);
    expect(extractSqlTables("WITH sales AS (SELECT * FROM secret) SELECT * FROM sales")).toEqual([
      "secret",
    ]);
    expect(
      extractSqlTables(
        "WITH RECURSIVE tree AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM tree WHERE n < 5) SELECT * FROM tree",
      ),
    ).toEqual([]);
    expect(
      extractSqlTables(
        "WITH RECURSIVE tree AS (SELECT * FROM base_nodes UNION ALL SELECT * FROM tree) SELECT * FROM tree",
      ),
    ).toEqual(["base_nodes"]);
  });

  it("ignores FROM inside scalar functions (EXTRACT, SUBSTRING, TRIM), strings, and comments", () => {
    const sql = `
      -- FROM ignored_in_comment
      /* JOIN also_ignored */
      SELECT
        EXTRACT(MONTH FROM order_date) AS m,
        SUBSTRING(sku FROM 1 FOR 3) AS prefix,
        TRIM(LEADING '0' FROM store_code) AS code,
        'SELECT * FROM fake_string_table' AS note,
        COALESCE((SELECT MAX(rate) FROM fx_rates), 1.0) AS fx
      FROM sales_fact
    `;
    expect(extractSqlTables(sql)).toEqual(["fx_rates", "sales_fact"]);
  });

  it("returns empty array for table-less expressions", () => {
    expect(extractSqlTables("SELECT 1 + 1 AS two")).toEqual([]);
  });
});

describe("extractReportQueryIds", () => {
  it("extracts query_ids from kpi_cards, tables, charts, and {{q_XX[...]}} templates", () => {
    const ids = extractReportQueryIds({
      title: "Q1 Report",
      executive_summary_template: "Total revenue was {{q_01[0].rev}} across {{ q_02[0].cnt }} stores.",
      kpi_cards: [{ label: "Revenue", query_id: "q_01", column: "rev" }],
      sections: [
        {
          heading: "Breakdown",
          body_template: "Top store is {{q_03[0].store}}.",
          tables: [{ title: "Stores", query_id: "q_03" }],
          charts: [{ type: "bar", title: "By Region", query_id: "q_04", x_col: "region", y_col: "rev" }],
        },
      ],
    });
    expect(ids.sort()).toEqual(["q_01", "q_02", "q_03", "q_04"]);
  });
});
