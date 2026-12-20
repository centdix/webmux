import { trimSpan, type DocText, type TextSpan } from "./markdown-review";
import type { LineRange } from "./types";

/** A rendered document's text with each run mapped back to the text node it came from. */
export interface DocIndex extends DocText {
  /** Each text run, with the source lines it came from when the renderer marked them. */
  segments: Array<{ node: Text; start: number; lines: LineRange | null }>;
}

const BLOCK_SELECTOR =
  "address,article,aside,blockquote,dd,details,div,dl,dt,figcaption,figure,h1,h2,h3,h4,h5,h6,li,ol,p,pre,section,summary,table,td,th,tr,ul";
/** Elements whose whitespace-only text is markup layout (`<ul>\n<li>`), not content. */
const LAYOUT_SELECTOR = "blockquote,details,div,dl,ol,section,table,tbody,tfoot,thead,tr,ul";
const HEADING = /^H[1-6]$/;

function parseLines(value: string): LineRange | null {
  const match = /^(\d+)-(\d+)$/.exec(value);
  return match ? { start: Number(match[1]), end: Number(match[2]) } : null;
}

/** The source lines of a text node, from its block's `data-lines`, narrowed to its top-level
 *  list item when the block lists them in `data-item-lines`. */
function sourceLines(node: Text): LineRange | null {
  const block = node.parentElement?.closest<HTMLElement>("[data-lines]");
  if (!block?.dataset.lines) return null;
  const items = block.dataset.itemLines?.split(",") ?? [];
  const list = block.firstElementChild;
  const item = list ? [...list.children].findIndex((child) => child.contains(node)) : -1;
  return parseLines(items[item] ?? "") ?? parseLines(block.dataset.lines);
}

/** The rendered text under `root`, one `\n` between blocks and for each `<br>`. Built the same way
 *  for capture and for matching, so a quote taken from it can be found again in a later render. */
export function buildDocIndex(root: Element): DocIndex {
  const segments: DocIndex["segments"] = [];
  const headings: DocIndex["headings"] = [];
  let text = "";
  let block: Element | null = null;
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Element) {
      if (node.tagName === "BR" && text) text += "\n";
      continue;
    }
    if (!(node instanceof Text) || !node.data) continue;
    const parent = node.parentElement;
    if (!parent || (parent.matches(LAYOUT_SELECTOR) && !node.data.trim())) continue;
    const nodeBlock = parent.closest(BLOCK_SELECTOR);
    if (nodeBlock !== block) {
      if (text && !text.endsWith("\n")) text += "\n";
      block = nodeBlock;
      if (block && HEADING.test(block.tagName)) {
        headings.push({ start: text.length, text: (block.textContent ?? "").replace(/\s+/g, " ").trim() });
      }
    }
    segments.push({ node, start: text.length, lines: sourceLines(node) });
    text += node.data;
  }
  return { text, headings, segments };
}

/** Index of the first segment whose node is at or after the boundary point. */
function firstSegmentAfter(index: DocIndex, container: Node, offset: number): number {
  const point = container.ownerDocument?.createRange();
  if (!point) return index.segments.length;
  point.setStart(container, offset);
  let low = 0;
  let high = index.segments.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    // comparePoint is -1 when the node's start lies before the boundary point.
    if (point.comparePoint(index.segments[middle].node, 0) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

function pointToOffset(index: DocIndex, container: Node, offset: number, side: "start" | "end"): number {
  const segment = index.segments.find((candidate) => candidate.node === container);
  if (segment) return segment.start + offset;
  const after = firstSegmentAfter(index, container, offset);
  if (side === "start") return after < index.segments.length ? index.segments[after].start : index.text.length;
  const before = index.segments[after - 1];
  return before ? before.start + before.node.data.length : 0;
}

/** The position in the indexed text of a DOM boundary point, such as a collapsed selection. */
export function offsetAtPoint(index: DocIndex, container: Node, offset: number): number {
  return pointToOffset(index, container, offset, "start");
}

/** The selected span of the indexed text, trimmed; null when it holds nothing but whitespace or
 *  lies wholly outside `root`. */
export function rangeToSpan(index: DocIndex, root: Element, range: Range): TextSpan | null {
  const whole = root.ownerDocument.createRange();
  whole.selectNodeContents(root);
  // An end past the document (a triple click ends at the next block) clamps to its edge.
  const startSide = whole.comparePoint(range.startContainer, range.startOffset);
  const endSide = whole.comparePoint(range.endContainer, range.endOffset);
  if (startSide > 0 || endSide < 0) return null;
  const start = startSide < 0 ? 0 : pointToOffset(index, range.startContainer, range.startOffset, "start");
  const end = endSide > 0 ? index.text.length : pointToOffset(index, range.endContainer, range.endOffset, "end");
  return trimSpan(index.text, { start, end });
}

/** A DOM range over a span of the indexed text. Offsets on a block separator move into the text
 *  on the span's side. */
export function spanToRange(index: DocIndex, span: TextSpan): Range | null {
  const { segments } = index;
  const first = segments.find((segment) => span.start < segment.start + segment.node.data.length);
  const last = segments.findLast((segment) => span.end > segment.start);
  if (!first || !last) return null;
  const range = first.node.ownerDocument.createRange();
  range.setStart(first.node, Math.max(0, span.start - first.start));
  range.setEnd(last.node, Math.min(last.node.data.length, span.end - last.start));
  return range;
}

/** The source lines a span of the indexed text comes from, or null when they aren't known. */
export function spanLines(index: DocIndex, span: TextSpan): LineRange | null {
  let lines: LineRange | null = null;
  for (const segment of index.segments) {
    if (segment.start >= span.end || segment.start + segment.node.data.length <= span.start) continue;
    if (!segment.lines) return null;
    lines = lines
      ? { start: Math.min(lines.start, segment.lines.start), end: Math.max(lines.end, segment.lines.end) }
      : segment.lines;
  }
  return lines;
}
