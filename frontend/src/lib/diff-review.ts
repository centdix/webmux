import { quoteLines, type ReviewPromptComment, type TextSpan } from "./markdown-review";
import { stripTerminalControls } from "./promptUtils";
import type { LineRange, MarkdownAnchor } from "./types";

/** One commentable line of a rendered diff. */
export interface DiffRow {
  el: HTMLTableRowElement;
  path: string;
  /** Counts hunks across the whole diff: rows of one hunk are contiguous in their file. */
  hunk: number;
  /** Null for an added line. */
  oldLine: number | null;
  /** Null for a deleted line. */
  newLine: number | null;
  /** The line after its `+`, `-` or space. */
  text: string;
}

const MIN_CONTEXT_ROWS = 8;

function lineNumber(row: Element, selector: string): number | null {
  const text = row.querySelector(selector)?.textContent?.trim();
  return text ? Number(text) : null;
}

/** The lines of a diff rendered line by line by diff2html; `paths` names its files in order. */
export function readDiffRows(root: Element, paths: string[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let hunk = 0;
  root.querySelectorAll(".d2h-file-wrapper").forEach((file, i) => {
    for (const el of file.querySelectorAll("tr")) {
      if (el.querySelector(".d2h-info")) {
        hunk++;
        continue;
      }
      const oldLine = lineNumber(el, ".line-num1");
      const newLine = lineNumber(el, ".line-num2");
      if (oldLine === null && newLine === null) continue;
      const sign = oldLine === null ? "+" : newLine === null ? "-" : " ";
      const text = `${sign}${el.querySelector(".d2h-code-line-ctn")?.textContent ?? ""}`;
      rows.push({ el, path: paths[i], hunk, oldLine, newLine, text });
    }
  });
  return rows;
}

function joinRows(rows: DiffRow[]): string {
  return rows.map((row) => row.text).join("\n");
}

function splitRows(text: string): string[] {
  return text ? text.split("\n") : [];
}

/** The rows from one row to another, in either order, stopping at the edge of the first one's hunk. */
export function selectRows(rows: DiffRow[], from: number, to: number): TextSpan {
  const step = Math.sign(to - from);
  let last = from;
  while (last !== to && rows[last + step].hunk === rows[from].hunk) last += step;
  return { start: Math.min(from, last), end: Math.max(from, last) + 1 };
}

/** An anchor for a range of rows of one hunk, with enough context to find them again. */
export function anchorRows(rows: DiffRow[], { start, end }: TextSpan): MarkdownAnchor {
  const { path } = rows[start];
  const fileStart = rows.findIndex((row) => row.path === path);
  const fileEnd = rows.findLastIndex((row) => row.path === path) + 1;
  for (let size = MIN_CONTEXT_ROWS; ; size *= 2) {
    const anchor = {
      quote: joinRows(rows.slice(start, end)),
      prefix: joinRows(rows.slice(Math.max(fileStart, start - size), start)),
      suffix: joinRows(rows.slice(end, Math.min(fileEnd, end + size))),
      heading: path,
    };
    const wholeFile = start - size <= fileStart && end + size >= fileEnd;
    if (wholeFile || locateRows(rows, anchor)?.start === start) return anchor;
  }
}

/** Where the anchor's lines are now, as a range of row positions. They must be unchanged, in the
 *  same file, and next to a line they were next to before. Among such places the one with the most
 *  unchanged lines around it wins; null when there is none or the best ones tie: no guessing. */
export function locateRows(rows: DiffRow[], anchor: MarkdownAnchor): TextSpan | null {
  const quote = anchor.quote.split("\n");
  const before = splitRows(anchor.prefix).reverse();
  const after = splitRows(anchor.suffix);
  const isLine = (at: number, text: string): boolean => rows[at]?.text === text && rows[at].path === anchor.heading;
  const countKept = (lines: string[], position: (i: number) => number): number => {
    const firstChanged = lines.findIndex((line, i) => !isLine(position(i), line));
    return firstChanged === -1 ? lines.length : firstChanged;
  };

  let best: TextSpan | null = null;
  let bestScore = -1;
  for (let start = 0; start + quote.length <= rows.length; start++) {
    const end = start + quote.length;
    if (rows[start].hunk !== rows[end - 1].hunk || !quote.every((line, i) => isLine(start + i, line))) continue;
    const score = countKept(before, (i) => start - 1 - i) + countKept(after, (i) => end + i);
    if (score === 0 && before.length + after.length > 0) continue;
    if (score > bestScore) {
      best = { start, end };
      bestScore = score;
    } else if (score === bestScore) best = null;
  }
  return best;
}

function lineRange(numbers: Array<number | null>): LineRange | null {
  const present = numbers.filter((number) => number !== null);
  return present.length > 0 ? { start: present[0], end: present[present.length - 1] } : null;
}

function rangeLabel({ start, end }: LineRange): string {
  return end > start ? `L${start}-${end}` : `L${start}`;
}

/** The path and lines of an anchor. Lines are numbered as in the file now; only when all of them
 *  are deleted are they numbered as before the change. */
export function diffLocation(rows: DiffRow[], anchor: MarkdownAnchor): string {
  const span = locateRows(rows, anchor);
  if (!span) return `${anchor.heading} [no longer in the diff]`;
  const located = rows.slice(span.start, span.end);
  const current = lineRange(located.map((row) => row.newLine));
  if (current) return `${anchor.heading} [${rangeLabel(current)}]`;
  const deleted = lineRange(located.map((row) => row.oldLine));
  return deleted ? `${anchor.heading} [deleted, was ${rangeLabel(deleted)}]` : `${anchor.heading}`;
}

/** The single message a diff review sends to the agent: the request, then each comment as its
 *  location, the quoted diff lines and the reviewer's text. */
export function formatDiffReviewPrompt(
  rows: DiffRow[],
  /** What the diff shows, e.g. "the uncommitted changes (git diff HEAD)". */
  subject: string,
  instruction: string,
  comments: Array<Pick<ReviewPromptComment, "anchor" | "text">>,
): string {
  const request = instruction.trim()
    ? `${instruction.trim()}\n\nComments on ${subject}:`
    : `Please address these comments on ${subject}:`;
  const items = comments.map(
    ({ anchor, text }) => `${diffLocation(rows, anchor)}\n${quoteLines(anchor.quote)}\n${text.trim()}`,
  );
  return stripTerminalControls([request, ...items].join("\n\n"));
}
