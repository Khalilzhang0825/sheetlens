import React from "react";

interface MarkdownRendererProps {
  text: string;
  onJumpQuery?: (queryId: string) => void;
}

/**
 * Render inline Markdown (**bold**, `code`, *italic*) + clickable [q_XX] provenance pills.
 * Pure React elements — zero dangerouslySetInnerHTML.
 */
export function renderInlineMarkdown(
  line: string,
  onJumpQuery?: (queryId: string) => void,
  keyPrefix = "in",
): React.ReactNode[] {
  // Match order: [q_XX] badge | **bold** | `inline code` | *italic*
  const tokenRegex = /(\[q_\d+\]|\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\n]+\*)/g;
  const parts = line.split(tokenRegex);
  const nodes: React.ReactNode[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;

    const qMatch = part.match(/^\[(q_\d+)\]$/);
    if (qMatch && onJumpQuery) {
      const qid = qMatch[1];
      nodes.push(
        <button
          key={`${keyPrefix}-q-${i}`}
          type="button"
          onClick={() => onJumpQuery(qid)}
          className="mx-0.5 inline-flex items-center rounded-md bg-emerald-50 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 ring-1 ring-emerald-200/80 transition hover:bg-emerald-100"
          title={`查看来源数据 ${qid}`}
        >
          [{qid}]
        </button>,
      );
      continue;
    }

    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${i}`} className="font-semibold text-stone-900">
          {renderInlineMarkdown(part.slice(2, -2), onJumpQuery, `${keyPrefix}-bi-${i}`)}
        </strong>,
      );
      continue;
    }

    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      const inner = part.slice(1, -1);
      // If model wrapped [q_01] or [q_01][q_02] in backticks, still render clickable provenance pills
      if (onJumpQuery && /^(\s*\[q_\d+\]\s*)+$/.test(inner)) {
        nodes.push(...renderInlineMarkdown(inner, onJumpQuery, `${keyPrefix}-cq-${i}`));
        continue;
      }
      nodes.push(
        <code
          key={`${keyPrefix}-c-${i}`}
          className="rounded bg-stone-100 px-1.5 py-0.5 font-mono text-[12px] text-stone-800"
        >
          {inner}
        </code>,
      );
      continue;
    }

    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      nodes.push(
        <em key={`${keyPrefix}-em-${i}`} className="italic text-stone-700">
          {part.slice(1, -1)}
        </em>,
      );
      continue;
    }

    nodes.push(<React.Fragment key={`${keyPrefix}-t-${i}`}>{part}</React.Fragment>);
  }

  return nodes;
}

function splitTableRow(row: string): string[] {
  const trimmed = row.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function parseTableAlignments(line: string): Array<"left" | "center" | "right"> {
  return splitTableRow(line).map((c) => {
    if (c.startsWith(":") && c.endsWith(":")) return "center";
    if (c.endsWith(":")) return "right";
    return "left";
  });
}

export function RichMarkdown({ text, onJumpQuery }: MarkdownRendererProps) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing fence
      blocks.push(
        <pre
          key={`code-${i}`}
          className="my-2 overflow-x-auto rounded-lg bg-stone-900 p-3 font-mono text-xs leading-relaxed text-stone-100"
        >
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${i}`} className="my-3 border-stone-200" />);
      i += 1;
      continue;
    }

    // Heading
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const content = hMatch[2];
      const cls =
        level === 1
          ? "mt-3 mb-1.5 text-base font-bold text-stone-900"
          : level === 2
            ? "mt-3.5 mb-1.5 text-[14px] font-semibold text-stone-900"
            : "mt-2.5 mb-1 text-[13px] font-semibold text-stone-800";
      blocks.push(
        <div key={`h-${i}`} className={cls}>
          {renderInlineMarkdown(content, onJumpQuery, `h-${i}`)}
        </div>,
      );
      i += 1;
      continue;
    }

    // GFM Table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headerCells = splitTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1]);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes("|")) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push(
        <div
          key={`tbl-${i}`}
          className="my-2.5 overflow-x-auto rounded-xl border border-stone-200 bg-white"
        >
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead className="bg-stone-50 text-stone-600">
              <tr>
                {headerCells.map((cell, ci) => (
                  <th
                    key={ci}
                    className={`border-b border-stone-200 px-3 py-2 font-semibold whitespace-nowrap ${
                      alignments[ci] === "right"
                        ? "text-right"
                        : alignments[ci] === "center"
                          ? "text-center"
                          : "text-left"
                    }`}
                  >
                    {renderInlineMarkdown(cell, onJumpQuery, `th-${i}-${ci}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100 text-stone-800">
              {bodyRows.map((row, ri) => (
                <tr key={ri} className="hover:bg-stone-50/70">
                  {headerCells.map((_, ci) => (
                    <td
                      key={ci}
                      className={`px-3 py-2 align-top ${
                        alignments[ci] === "right"
                          ? "text-right tabular-nums"
                          : alignments[ci] === "center"
                            ? "text-center"
                            : "text-left"
                      }`}
                    >
                      {renderInlineMarkdown(row[ci] ?? "", onJumpQuery, `td-${i}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push(
        <blockquote
          key={`bq-${i}`}
          className="my-2 border-l-3 border-amber-400 bg-amber-50/60 px-3 py-2 text-[13px] text-stone-700 rounded-r-lg"
        >
          {quoteLines.map((ql, qi) => (
            <p key={qi} className={qi > 0 ? "mt-1" : ""}>
              {renderInlineMarkdown(ql, onJumpQuery, `bq-${i}-${qi}`)}
            </p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^[-*•]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*•]\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${i}`} className="my-2 space-y-1.5 pl-4 list-disc text-stone-800">
          {items.map((item, idx) => (
            <li key={idx} className="leading-relaxed">
              {renderInlineMarkdown(item, onJumpQuery, `ul-${i}-${idx}`)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ol key={`ol-${i}`} className="my-2 space-y-1.5 pl-5 list-decimal text-stone-800">
          {items.map((item, idx) => (
            <li key={idx} className="leading-relaxed">
              {renderInlineMarkdown(item, onJumpQuery, `ol-${i}-${idx}`)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (collect consecutive plain lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (!cur) break;
      const isNextBlockStart =
        paraLines.length > 0 &&
        (cur.startsWith("```") ||
          cur.startsWith(">") ||
          /^(#{1,4})\s+.+$/.test(cur) ||
          /^[-*•]\s+/.test(cur) ||
          /^\d+\.\s+/.test(cur) ||
          /^(-{3,}|\*{3,}|_{3,})$/.test(cur) ||
          (cur.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])));
      if (isNextBlockStart) break;
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length === 0) {
      // Defensive forward-progress guarantee: never allow an infinite loop on malformed/streaming prefixes
      i += 1;
      continue;
    }
    blocks.push(
      <p key={`p-${i}`} className="my-1.5 leading-relaxed text-stone-800">
        {paraLines.map((pl, pi) => (
          <React.Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInlineMarkdown(pl, onJumpQuery, `p-${i}-${pi}`)}
          </React.Fragment>
        ))}
      </p>,
    );
  }

  return <div className="space-y-0.5 text-[14px] leading-relaxed">{blocks}</div>;
}
