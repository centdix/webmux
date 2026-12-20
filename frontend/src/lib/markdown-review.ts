import { stripTerminalControls } from "./promptUtils";
import type { MarkdownAnchor } from "./types";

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

/** Where the anchor's quote is now. The quote must match exactly; when it occurs more than once,
 *  the one occurrence that best fits the context and heading wins. Null when the quote is gone or
 *  when occurrences tie: no guessing. */
export function locateAnchor(doc: DocText, anchor: MarkdownAnchor): TextSpan | null {
  const { text } = doc;
  const { quote, prefix, suffix } = anchor;
  const starts: number[] = [];
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) starts.push(at);
  if (starts.length === 0) return null;
  if (starts.length === 1) return { start: starts[0], end: starts[0] + quote.length };

  let best: number | null = null;
  let bestScore = 0;
  let tied = false;
  for (const start of starts) {
    const end = start + quote.length;
    const score =
      Number(start >= prefix.length && text.startsWith(prefix, start - prefix.length)) +
      Number(text.startsWith(suffix, end)) +
      Number(headingAt(doc, start) === anchor.heading);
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

export interface ReviewPromptComment {
  anchor: MarkdownAnchor;
  text: string;
  /** The quote is no longer in the document as it stands. */
  outdated: boolean;
}

function quoteLines(quote: string): string {
  return quote
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

/** The single message a review sends to the agent: the request, then each comment in order with
 *  the passage it is about. */
export function formatMarkdownReviewPrompt(path: string, instruction: string, comments: ReviewPromptComment[]): string {
  const request = instruction.trim()
    ? `${instruction.trim()}\n\nReview of ${path}:`
    : `Please revise ${path} using this feedback.`;
  const items = comments.map((comment, index) => {
    const title = comment.anchor.heading ? `${index + 1}. ${comment.anchor.heading}` : `${index + 1}.`;
    const outdated = comment.outdated
      ? "\n(This passage has changed in the document since the comment was written.)"
      : "";
    return `${title}\n${quoteLines(comment.anchor.quote)}${outdated}\n\n${comment.text.trim()}`;
  });
  const legend = "Lines starting with > quote the document; the text under each quote is the reviewer's comment.";
  return stripTerminalControls([request, legend, ...items].join("\n\n"));
}
