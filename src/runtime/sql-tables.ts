import type { ReportSpec } from "../contracts.js";

type TokenKind = "word" | "quoted" | "string" | "punct" | "number";

interface SqlToken {
  kind: TokenKind;
  value: string;
  upper: string;
}

const NON_FUNC_PREV_KEYWORDS = new Set([
  "IN",
  "EXISTS",
  "ANY",
  "ALL",
  "SOME",
  "NOT",
  "AND",
  "OR",
  "ON",
  "WHERE",
  "HAVING",
  "WHEN",
  "THEN",
  "ELSE",
  "CASE",
  "AS",
  "VALUES",
  "FROM",
  "JOIN",
  "USING",
  "OVER",
  "FILTER",
  "WITHIN",
  "PARTITION",
  "ORDER",
  "GROUP",
  "RETURNING",
  "SET",
  "SELECT",
  "DISTINCT",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "WITH",
  "LATERAL",
  "MATERIALIZED",
  "BY",
  "INTO",
  "TABLE",
]);

const CLAUSE_END_KEYWORDS = new Set([
  "WHERE",
  "GROUP",
  "HAVING",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "QUALIFY",
  "WINDOW",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "SELECT",
  "SET",
  "VALUES",
  "RETURNING",
  "FOR",
  "INTO",
  "ON",
  "USING",
  "PIVOT",
  "UNPIVOT",
]);

const JOIN_PREFIX_KEYWORDS = new Set([
  "LEFT",
  "RIGHT",
  "FULL",
  "INNER",
  "OUTER",
  "CROSS",
  "NATURAL",
  "ASOF",
  "POSITIONAL",
  "SEMI",
  "ANTI",
]);

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i];

    // Whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Single-line comment --
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    // Single-quoted string
    if (ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      tokens.push({ kind: "string", value: sql.slice(i, j), upper: "" });
      i = j;
      continue;
    }

    // Dollar-quoted string $$...$$ or $tag$...$tag$
    if (ch === "$") {
      const tagMatch = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx !== -1) {
          tokens.push({ kind: "string", value: sql.slice(i, endIdx + tag.length), upper: "" });
          i = endIdx + tag.length;
          continue;
        }
      }
    }

    // Double-quoted or backtick identifier
    if (ch === '"' || ch === "`") {
      const quote = ch;
      let j = i + 1;
      let unescaped = "";
      while (j < n) {
        if (sql[j] === quote) {
          if (sql[j + 1] === quote) {
            unescaped += quote;
            j += 2;
            continue;
          }
          j++;
          break;
        }
        unescaped += sql[j];
        j++;
      }
      tokens.push({ kind: "quoted", value: unescaped, upper: unescaped.toUpperCase() });
      i = j;
      continue;
    }

    // Word / identifier
    if (/[A-Za-z_\u0080-\uffff]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[j])) j++;
      const val = sql.slice(i, j);
      tokens.push({ kind: "word", value: val, upper: val.toUpperCase() });
      i = j;
      continue;
    }

    // Number
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9.eE_]/.test(sql[j])) j++;
      tokens.push({ kind: "number", value: sql.slice(i, j), upper: "" });
      i = j;
      continue;
    }

    // Punctuation
    tokens.push({ kind: "punct", value: ch, upper: ch });
    i++;
  }

  return tokens;
}

interface ScopeFrame {
  isFunctionCall: boolean;
  inFromList: boolean;
  expectingCteName: boolean;
  inWithHeader: boolean;
  cteParenDepth: number;
}

/**
 * Extracts table references from DuckDB SQL while excluding CTE names declared
 * in `WITH ... AS (...)` and avoiding false positives inside scalar functions
 * such as `EXTRACT(MONTH FROM col)` or `SUBSTRING(s FROM 1 FOR 2)`.
 */
export function extractSqlTables(sql: string): string[] {
  const tokens = tokenizeSql(sql);
  return extractTablesFromTokens(tokens, new Set<string>());
}

function extractTablesFromTokens(tokens: SqlToken[], inheritedCteNames: Set<string>): string[] {
  const cteNames = new Set<string>(inheritedCteNames);
  const resolvedTables: string[] = [];

  const stack: ScopeFrame[] = [
    {
      isFunctionCall: false,
      inFromList: false,
      expectingCteName: false,
      inWithHeader: false,
      cteParenDepth: 0,
    },
  ];

  const top = () => stack[stack.length - 1];

  const isIdent = (tok: SqlToken | undefined): tok is SqlToken =>
    Boolean(tok && (tok.kind === "word" || tok.kind === "quoted"));

  // Reads `ident` or `schema.ident` starting at `idx`.
  // Returns `{ tableName, nextIdx }` or `null` if subquery / table function.
  const readTableTarget = (startIdx: number): { tableName: string | null; nextIdx: number } => {
    let idx = startIdx;
    while (idx < tokens.length && tokens[idx].kind === "word" && tokens[idx].upper === "LATERAL") {
      idx++;
    }
    const first = tokens[idx];
    if (!first) return { tableName: null, nextIdx: idx };
    if (first.kind === "punct" && first.value === "(") {
      // Subquery: leave '(' for the main loop to step into.
      return { tableName: null, nextIdx: idx };
    }
    if (!isIdent(first)) {
      return { tableName: null, nextIdx: idx };
    }

    // Check schema.table
    const second = tokens[idx + 1];
    const third = tokens[idx + 2];
    if (second?.kind === "punct" && second.value === "." && isIdent(third)) {
      // Check if schema.func(...)
      if (tokens[idx + 3]?.kind === "punct" && tokens[idx + 3].value === "(") {
        return { tableName: null, nextIdx: idx + 3 };
      }
      const schemaLower = first.value.toLowerCase();
      const name = schemaLower === "main" ? third.value : `${first.value}.${third.value}`;
      return { tableName: name, nextIdx: idx + 3 };
    }

    // Check if table-valued function `func(...)`
    if (second?.kind === "punct" && second.value === "(") {
      return { tableName: null, nextIdx: idx + 1 };
    }

    return { tableName: first.value, nextIdx: idx + 1 };
  };

  const recordIfBaseTable = (tableName: string | null) => {
    if (!tableName) return;
    if (!cteNames.has(tableName.toLowerCase())) {
      resolvedTables.push(tableName);
    }
  };

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const frame = top();

    if (tok.kind === "punct" && tok.value === "(") {
      const isFunc = Boolean(
        prev &&
          ((prev.kind === "word" && !NON_FUNC_PREV_KEYWORDS.has(prev.upper)) ||
            prev.kind === "quoted"),
      );
      stack.push({
        isFunctionCall: isFunc,
        inFromList: false,
        expectingCteName: false,
        inWithHeader: false,
        cteParenDepth: 0,
      });
      i++;
      continue;
    }

    if (tok.kind === "punct" && tok.value === ")") {
      if (stack.length > 1) {
        stack.pop();
      } else {
        frame.inFromList = false;
      }
      i++;
      continue;
    }

    if (tok.kind === "punct" && tok.value === ";") {
      frame.inFromList = false;
      frame.inWithHeader = false;
      frame.expectingCteName = false;
      i++;
      continue;
    }

    // Inside a direct function call like EXTRACT(MONTH FROM col), do not parse FROM as table source.
    if (frame.isFunctionCall) {
      i++;
      continue;
    }

    // Handle WITH [RECURSIVE] cte1 [(cols)] AS [MATERIALIZED] (...) [, cte2 AS (...)]
    if (tok.kind === "word" && tok.upper === "WITH") {
      let j = i + 1;
      let isRecursive = false;
      if (tokens[j]?.kind === "word" && tokens[j].upper === "RECURSIVE") {
        isRecursive = true;
        j++;
      }
      // Parse CTE headers at this paren depth, stepping into each CTE body cleanly.
      while (j < tokens.length) {
        const nameTok = tokens[j];
        if (!isIdent(nameTok)) break;
        // Distinguish `WITH <cte> AS (` vs non-CTE usage
        let k = j + 1;
        // Optional column list `(c1, c2)`
        if (tokens[k]?.kind === "punct" && tokens[k].value === "(") {
          let depth = 1;
          k++;
          while (k < tokens.length && depth > 0) {
            if (tokens[k].kind === "punct" && tokens[k].value === "(") depth++;
            else if (tokens[k].kind === "punct" && tokens[k].value === ")") depth--;
            k++;
          }
        }
        if (tokens[k]?.kind === "word" && tokens[k].upper === "AS") {
          k++;
          if (tokens[k]?.kind === "word" && tokens[k].upper === "NOT") k++;
          if (tokens[k]?.kind === "word" && tokens[k].upper === "MATERIALIZED") k++;
          if (tokens[k]?.kind === "punct" && tokens[k].value === "(") {
            const cteLower = nameTok.value.toLowerCase();
            // Only recursive CTEs can reference themselves inside their own body.
            if (isRecursive) {
              cteNames.add(cteLower);
            }
            // Find matching ')' for this CTE body, scan its inner tokens recursively!
            let depth = 1;
            const bodyStart = k + 1;
            let bodyEnd = bodyStart;
            while (bodyEnd < tokens.length && depth > 0) {
              if (tokens[bodyEnd].kind === "punct" && tokens[bodyEnd].value === "(") depth++;
              else if (tokens[bodyEnd].kind === "punct" && tokens[bodyEnd].value === ")") depth--;
              if (depth === 0) break;
              bodyEnd++;
            }
            for (const innerTable of extractTablesFromTokens(
              tokens.slice(bodyStart, bodyEnd),
              cteNames,
            )) {
              resolvedTables.push(innerTable);
            }
            // Non-recursive CTE becomes visible to subsequent CTEs and the outer query only after its body.
            if (!isRecursive) {
              cteNames.add(cteLower);
            }
            j = bodyEnd + 1;
            if (tokens[j]?.kind === "punct" && tokens[j].value === ",") {
              j++;
              continue;
            }
            break;
          }
        }
        break;
      }
      i = j;
      continue;
    }

    if (tok.kind === "word" && (tok.upper === "FROM" || tok.upper === "JOIN")) {
      if (tok.upper === "FROM") {
        frame.inFromList = true;
      }
      const { tableName, nextIdx } = readTableTarget(i + 1);
      recordIfBaseTable(tableName);
      i = nextIdx;
      continue;
    }

    if (tok.kind === "word" && (tok.upper === "PIVOT" || tok.upper === "UNPIVOT")) {
      // DuckDB `PIVOT table_name ON ...` (only when not preceded by a FROM table as `FROM t PIVOT (...)`)
      if (tokens[i + 1] && isIdent(tokens[i + 1])) {
        const afterTarget = tokens[i + 2];
        if (afterTarget?.kind === "word" && afterTarget.upper === "ON") {
          const { tableName, nextIdx } = readTableTarget(i + 1);
          recordIfBaseTable(tableName);
          i = nextIdx;
          continue;
        }
      }
    }

    if (frame.inFromList) {
      if (tok.kind === "punct" && tok.value === ",") {
        const { tableName, nextIdx } = readTableTarget(i + 1);
        recordIfBaseTable(tableName);
        i = nextIdx;
        continue;
      }
      if (tok.kind === "word" && CLAUSE_END_KEYWORDS.has(tok.upper) && !JOIN_PREFIX_KEYWORDS.has(tok.upper)) {
        frame.inFromList = false;
      }
    }

    i++;
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const name of resolvedTables) {
    const lower = name.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    result.push(name);
  }
  return result;
}

/**
 * Extracts all `query_id` handles referenced anywhere in a `ReportSpec`:
 * `kpi_cards`, `sections[].tables`, `sections[].charts`, and `{{q_XX[...]}}` templates.
 */
export function extractReportQueryIds(reportSpec: ReportSpec): string[] {
  const ids = new Set<string>();

  for (const card of reportSpec.kpi_cards ?? []) {
    if (card.query_id) ids.add(card.query_id);
  }

  const collectTemplateIds = (template: string | undefined) => {
    if (!template) return;
    const bracketOrDotRe = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[|\.)/g;
    let m: RegExpExecArray | null;
    while ((m = bracketOrDotRe.exec(template)) !== null) {
      ids.add(m[1]);
    }
    const bareQueryRe = /\{\{\s*(q_\d+)\s*\}\}/g;
    while ((m = bareQueryRe.exec(template)) !== null) {
      ids.add(m[1]);
    }
  };

  collectTemplateIds(reportSpec.executive_summary_template);

  for (const section of reportSpec.sections ?? []) {
    collectTemplateIds(section.body_template);
    for (const tbl of section.tables ?? []) {
      if (tbl.query_id) ids.add(tbl.query_id);
    }
    for (const chart of section.charts ?? []) {
      if (chart.query_id) ids.add(chart.query_id);
    }
  }

  return [...ids];
}
