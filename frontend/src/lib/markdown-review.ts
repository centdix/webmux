import { stripTerminalControls } from "./promptUtils";
import type { LineRange, MarkdownAnchor, MarkdownComment, MarkdownReviewEntry } from "./types";

/** A rendered document's text, blocks separated by `\n`, with where each heading starts. */
export interface DocText {
  text: string;
  headings: Array<{ start: number; text: string }>;
}

export interface TextSpan {
  start: number;
  end: number;
}

const MIN_CONTEXT = 32;

/** The heading a position falls under: the last one starting at or before it. */
export function headingAt(doc: DocText, position: number): string | null {
  let heading: string | null = null;
  for (const candidate of doc.headings) {
    if (candidate.start > position) break;
    heading = candidate.text;
  }
  return heading;
}

/** The span without the whitespace at its ends, or null when nothing else is left. */
export function trimSpan(text: string, span: TextSpan): TextSpan | null {
  let { start, end } = span;
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;
  return start < end ? { start, end } : null;
}

/** An anchor for a nonempty span, with just enough context to find that span again. */
export function createAnchor(doc: DocText, span: TextSpan): MarkdownAnchor {
  const { text } = doc;
  const quote = text.slice(span.start, span.end);
  const heading = headingAt(doc, span.start);
  for (let size = MIN_CONTEXT; ; size *= 2) {
    const anchor = {
      quote,
      prefix: text.slice(Math.max(0, span.start - size), span.start),
      suffix: text.slice(span.end, span.end + size),
      heading,
    };
    const wholeContext = span.start - size <= 0 && span.end + size >= text.length;
    if (wholeContext || locateAnchor(doc, anchor)?.start === span.start) return anchor;
  }
}

/** Where the anchor's quote is now. The quote must match exactly, with the text right before or
 *  right after it unchanged: a quote that only survives elsewhere is not the same passage. Among
 *  such occurrences the one that also keeps the other side or the heading wins. Null when no
 *  occurrence qualifies or the best ones tie: no guessing. */
export function locateAnchor(doc: DocText, anchor: MarkdownAnchor): TextSpan | null {
  const { text } = doc;
  const { quote, prefix, suffix } = anchor;
  let best: number | null = null;
  let bestScore = 0;
  let tied = false;
  for (let start = text.indexOf(quote); start !== -1; start = text.indexOf(quote, start + 1)) {
    const prefixKept = start >= prefix.length && text.startsWith(prefix, start - prefix.length);
    const suffixKept = text.startsWith(suffix, start + quote.length);
    if (!prefixKept && !suffixKept) continue;
    const score = Number(prefixKept) + Number(suffixKept) + Number(headingAt(doc, start) === anchor.heading);
    if (score > bestScore) {
      best = start;
      bestScore = score;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }
  return best === null || tied ? null : { start: best, end: best + quote.length };
}

/** Comments numbered in document order; those whose passage can't be found come last. */
export function orderReviewEntries(
  comments: MarkdownComment[],
  spans: Map<string, TextSpan | null>,
): MarkdownReviewEntry[] {
  const placed = comments
    .filter((comment) => spans.get(comment.id))
    .sort((a, b) => (spans.get(a.id)?.start ?? 0) - (spans.get(b.id)?.start ?? 0));
  const changed = comments.filter((comment) => !spans.get(comment.id));
  return [...placed, ...changed].map((comment, i) => ({ comment, number: i + 1, changed: !spans.get(comment.id) }));
}

/** The comments whose passage covers a position of the text. */
export function commentsAt(
  entries: MarkdownReviewEntry[],
  spans: Map<string, TextSpan | null>,
  offset: number,
): string[] {
  return entries
    .filter(({ comment }) => {
      const span = spans.get(comment.id);
      return span && span.start <= offset && offset < span.end;
    })
    .map(({ comment }) => comment.id);
}

const MARKER_GAP_PX = 22;

export interface MarkerGroup {
  ids: string[];
  numbers: number[];
  top: number;
}

/** Markers sorted top to bottom; markers closer than `gap` to the previous one join its group. */
export function groupMarkers(
  markers: Array<{ id: string; number: number; top: number }>,
  gap = MARKER_GAP_PX,
): MarkerGroup[] {
  const groups: MarkerGroup[] = [];
  for (const marker of [...markers].sort((a, b) => a.top - b.top)) {
    const last = groups.at(-1);
    if (last && marker.top - last.top < gap) {
      last.ids.push(marker.id);
      last.numbers.push(marker.number);
    } else groups.push({ ids: [marker.id], numbers: [marker.number], top: marker.top });
  }
  return groups;
}

export interface ReviewPromptComment {
  anchor: MarkdownAnchor;
  text: string;
  /** Where the quote is in the file now; null when it can no longer be found there. */
  lines: LineRange | null;
}

function label(lines: LineRange | null): string {
  if (!lines) return "[no longer in the file]";
  return lines.end > lines.start ? `[L${lines.start}-${lines.end}]` : `[L${lines.start}]`;
}

/** Text as a Markdown code block, fenced by more backticks than it contains in a row. Unlike in a
 *  `>` quote, nothing in it is read as Markdown and what follows can't become part of it. */
function codeBlock(text: string, language: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

/** The single message a review sends to the agent: the overall instruction if any, what the
 *  comments are on, then each comment as its location, the selected text and the reviewer's words.
 *  It asks for nothing itself: the reviewer's words do. */
export function formatReviewPrompt(
  subject: string,
  instruction: string,
  comments: Array<{ location: string; quote: string; text: string }>,
  /** The language of the selected text, for its code block. */
  language = "",
): string {
  const heading = `Comments on ${subject}:`;
  const intro = instruction.trim() ? [instruction.trim(), heading] : [heading];
  const items = comments.map(
    ({ location, quote, text }) => `${location}\n${codeBlock(quote, language)}\n\n${text.trim()}`,
  );
  return stripTerminalControls([...intro, ...items].join("\n\n"));
}

export function formatMarkdownReviewPrompt(path: string, instruction: string, comments: ReviewPromptComment[]): string {
  return formatReviewPrompt(
    `${path} (line numbers are for the file as it is now)`,
    instruction,
    comments.map(({ anchor, text, lines }) => ({ location: label(lines), quote: anchor.quote, text })),
  );
}
