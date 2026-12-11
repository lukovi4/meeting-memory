// Minimal Markdown renderer for answers: paragraphs, headings, lists, quotes,
// tables, code and emphasis. Images are dropped and links are not clickable.
// Line citations like [L2] are rendered by the caller (renderCitation);
// citationIds collects them with the same parser.

import { Fragment, type ReactNode } from "react";

type Block =
  | { type: "p"; lines: string[] }
  | { type: "h"; level: number; text: string }
  | { type: "list"; ordered: boolean; items: { level: number; ordered: boolean; text: string }[] }
  | { type: "quote"; lines: string[] }
  | { type: "table"; rows: string[][] }
  | { type: "code"; text: string }
  | { type: "hr" };

const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const NUMBERED = /^(\s*)\d+[.)]\s+(.*)$/;

function parseBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
      i++;
      blocks.push({ type: "code", text: body.join("\n") });
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const heading = /^\s*(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ type: "h", level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }
    const listMatch = BULLET.exec(line) ?? NUMBERED.exec(line);
    if (listMatch) {
      const ordered = !BULLET.test(line);
      const items: { level: number; ordered: boolean; text: string }[] = [];
      while (i < lines.length && lines[i].trim()) {
        const m = BULLET.exec(lines[i]) ?? NUMBERED.exec(lines[i]);
        if (m) {
          items.push({
            level: Math.min(3, Math.floor(m[1].length / 2)),
            ordered: !BULLET.test(lines[i]),
            text: m[2],
          });
        } else if (items.length) {
          items[items.length - 1].text += ` ${lines[i].trim()}`;
        }
        i++;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        body.push(lines[i++].replace(/^\s*>\s?/, ""));
      }
      blocks.push({ type: "quote", lines: body });
      continue;
    }
    if (/^\s*\|/.test(line)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        const row = lines[i++].trim().replace(/^\||\|$/g, "");
        if (/^[\s|:-]+$/.test(row)) continue; // header separator row
        rows.push(row.split("|").map((c) => c.trim()));
      }
      blocks.push({ type: "table", rows });
      continue;
    }
    const body: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|#{1,6}\s|>|\|)/.test(lines[i]) &&
      !BULLET.test(lines[i]) &&
      !NUMBERED.test(lines[i])
    ) {
      body.push(lines[i++]);
    }
    blocks.push({ type: "p", lines: body });
  }
  return blocks;
}

// Alternation order matters: code, image, line citation, link, bold,
// strikethrough, italic.
const INLINE =
  /(`[^`\n]+`)|(!\[[^\]\n]*\]\([^)\n]*\))|(\[\s*L\d+(?:\s*[,;]\s*L\d+)*\s*\](?!\())|(\[[^\]\n]+\]\([^)\n]+\))|(\*\*[^\n]+?\*\*|__[^\n]+?__)|(~~[^~\n]+?~~)|(\*(?!\s)[^*\n]+?\*|(?<![\p{L}\p{N}])_(?!\s)[^_\n]+?_(?![\p{L}\p{N}]))/gu;

function inline(
  text: string,
  renderCitation: (id: string, key: string) => ReactNode,
  keyPrefix: string,
): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(INLINE)) {
    const start = m.index ?? 0;
    if (start > last) out.push(text.slice(last, start));
    const key = `${keyPrefix}-${n++}`;
    const [whole, code, image, citation, link, bold, strike] = m;
    if (code) {
      out.push(
        <code key={key} className="rounded bg-neutral-100 px-1 py-0.5 text-[0.9em]">
          {code.slice(1, -1)}
        </code>,
      );
    } else if (image) {
      // images are not shown
    } else if (citation) {
      const ids = citation.match(/L\d+/g) ?? [];
      out.push(
        <Fragment key={key}>
          {ids.map((id, j) => renderCitation(id, `${key}-${j}`))}
        </Fragment>,
      );
    } else if (link) {
      const lm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(link);
      out.push(
        <span key={key}>
          {lm ? inline(lm[1], renderCitation, key) : link}
          {lm && <span className="text-neutral-400"> ({lm[2]})</span>}
        </span>,
      );
    } else if (bold) {
      out.push(
        <strong key={key} className="font-semibold">
          {inline(bold.slice(2, -2), renderCitation, key)}
        </strong>,
      );
    } else if (strike) {
      out.push(<del key={key}>{inline(strike.slice(2, -2), renderCitation, key)}</del>);
    } else {
      out.push(<em key={key}>{inline(whole.slice(1, -1), renderCitation, key)}</em>);
    }
    last = start + whole.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/**
 * Line ids cited as [L…], exactly as the renderer shows them (none inside code
 * blocks), in order of appearance, without duplicates.
 */
export function citationIds(text: string): string[] {
  const ids: string[] = [];
  const collect = (id: string) => {
    if (!ids.includes(id)) ids.push(id);
    return null;
  };
  for (const b of parseBlocks(text)) {
    const parts =
      b.type === "p" || b.type === "quote"
        ? b.lines
        : b.type === "h"
          ? [b.text]
          : b.type === "list"
            ? b.items.map((item) => item.text)
            : b.type === "table"
              ? b.rows.flat()
              : [];
    for (const part of parts) inline(part, collect, "c");
  }
  return ids;
}

export function Markdown({
  text,
  renderCitation,
}: {
  text: string;
  renderCitation: (id: string, key: string) => ReactNode;
}) {
  const blocks = parseBlocks(text);
  return (
    <div className="space-y-3 leading-7">
      {blocks.map((b, i) => {
        const k = `b${i}`;
        switch (b.type) {
          case "p":
            return (
              <p key={k}>
                {b.lines.map((line, j) => (
                  <Fragment key={j}>
                    {j > 0 && <br />}
                    {inline(line, renderCitation, `${k}-${j}`)}
                  </Fragment>
                ))}
              </p>
            );
          case "h":
            return (
              <p
                key={k}
                className={`font-semibold ${b.level <= 2 ? "pt-2 text-lg" : "pt-1"}`}
              >
                {inline(b.text, renderCitation, k)}
              </p>
            );
          case "list": {
            const items = b.items.map((item, j) => (
              <li
                key={j}
                style={{
                  marginLeft: `${item.level * 1.25}rem`,
                  // nested item of the other list type keeps its own marker
                  listStyleType: item.ordered === b.ordered ? undefined : item.ordered ? "decimal" : "disc",
                }}
                className="pl-1"
              >
                {inline(item.text, renderCitation, `${k}-${j}`)}
              </li>
            ));
            return b.ordered ? (
              <ol key={k} className="list-decimal space-y-1 pl-6">
                {items}
              </ol>
            ) : (
              <ul key={k} className="list-disc space-y-1 pl-6">
                {items}
              </ul>
            );
          }
          case "quote":
            return (
              <blockquote key={k} className="border-l-2 border-neutral-200 pl-4 text-neutral-600">
                {b.lines.map((line, j) => (
                  <Fragment key={j}>
                    {j > 0 && <br />}
                    {inline(line, renderCitation, `${k}-${j}`)}
                  </Fragment>
                ))}
              </blockquote>
            );
          case "table":
            return (
              <div key={k} className="overflow-x-auto">
                <table className="w-full border-collapse text-sm">
                  <tbody>
                    {b.rows.map((row, r) => (
                      <tr key={r} className="border-b border-neutral-100">
                        {row.map((cell, c) => {
                          const Cell = r === 0 ? "th" : "td";
                          return (
                            <Cell key={c} className="px-2 py-1.5 text-left align-top font-normal first:pl-0">
                              {r === 0 ? (
                                <span className="font-semibold">{inline(cell, renderCitation, `${k}-${r}-${c}`)}</span>
                              ) : (
                                inline(cell, renderCitation, `${k}-${r}-${c}`)
                              )}
                            </Cell>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "code":
            return (
              <pre key={k} className="overflow-x-auto rounded-lg bg-neutral-50 p-3 text-sm leading-6">
                <code>{b.text}</code>
              </pre>
            );
          case "hr":
            return <hr key={k} className="border-neutral-200" />;
        }
      })}
    </div>
  );
}
