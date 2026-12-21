import DOMPurify from "dompurify";
import { marked, type Token, type Tokens } from "marked";
import type { LineRange, MarkdownBlock } from "./types";

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A" && node.hasAttribute("href")) {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

const CACHE_SIZE = 500;
/** Sanitized HTML per block source: a streaming reply re-renders only the block that grows. */
const blockCache = new Map<string, string>();

const VOID_TAGS = new Set([
  "area",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

/** How many `tag` elements a block of raw HTML leaves open. */
function openDepth(raw: string, tag: string): number {
  const opens = raw.match(new RegExp(`<${tag}(?:\\s[^>]*)?>`, "gi"))?.length ?? 0;
  const closes = raw.match(new RegExp(`</${tag}\\s*>`, "gi"))?.length ?? 0;
  return opens - closes;
}

/** Top-level tokens grouped into blocks. A raw HTML element spanning blank lines (`<details>` with
 *  markdown inside) is one block from its opening tag through its closing one. */
function groupBlocks(tokens: Token[]): Token[][] {
  const blocks: Token[][] = [];
  let open: { tag: string; depth: number; tokens: Token[] } | null = null;
  for (const token of tokens) {
    if (open) {
      open.tokens.push(token);
      if (token.type !== "code") open.depth += openDepth(token.raw, open.tag);
      if (open.depth <= 0) open = null;
      continue;
    }
    if (token.type === "space") continue;
    const block = [token];
    blocks.push(block);
    const tag = token.type === "html" ? /^\s*<([a-z][\w-]*)/i.exec(token.raw)?.[1]?.toLowerCase() : undefined;
    if (tag && !VOID_TAGS.has(tag)) {
      const depth = openDepth(token.raw, tag);
      if (depth > 0) open = { tag, depth, tokens: block };
    }
  }
  return blocks;
}

function renderBlock(tokens: Token[], links: string): string {
  const key = links + tokens.map((token) => token.raw).join("");
  const cached = blockCache.get(key);
  if (cached !== undefined) {
    blockCache.delete(key);
    blockCache.set(key, cached);
    return cached;
  }
  const html = DOMPurify.sanitize(marked.parser(tokens, { gfm: true, async: false }));
  blockCache.set(key, html);
  if (blockCache.size > CACHE_SIZE) blockCache.delete(blockCache.keys().next().value ?? "");
  return html;
}

/** The text of a Markdown document on one line. The parsed page is never shown, so it loads and runs nothing. */
export function markdownToLine(source: string): string {
  const { body } = new DOMParser().parseFromString(marked.parse(source, { gfm: true, async: false }), "text/html");
  for (const lineBreak of body.querySelectorAll("br")) lineBreak.replaceWith(" ");
  return (body.textContent ?? "").replace(/\s+/g, " ").trim();
}

function newlines(text: string): number {
  let count = 0;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count++;
  return count;
}

/** The lines `raw` covers when it starts on `start`, trailing line breaks left out. */
function linesOf(raw: string, start: number): LineRange {
  return { start, end: start + newlines(raw.replace(/\n+$/, "")) };
}

function isList(token: Token): token is Tokens.List {
  return token.type === "list";
}

/** Lines of each top-level item of a list token, or none if an item can't be found in the list. */
function listItemLines(list: Tokens.List, start: number): LineRange[] {
  const lines: LineRange[] = [];
  let cursor = 0;
  for (const item of list.items) {
    const at = list.raw.indexOf(item.raw, cursor);
    if (at === -1) return [];
    lines.push(linesOf(item.raw, start + newlines(list.raw.slice(0, at))));
    cursor = at + item.raw.length;
  }
  return lines;
}

/** Markdown to HTML that is safe to `{@html}` (GFM, then sanitized), one string per top-level
 *  block: while a reply streams in, only its last block changes. Blocks that render to nothing
 *  (link definitions, comments) are left out. */
export function renderMarkdownBlocks(source: string): string[] {
  return renderMarkdownBlocksWithLines(source).map((block) => block.html);
}

/** `renderMarkdownBlocks`, with the source lines of each block. The tokens' raw text adds up to
 *  the source, so counting line breaks through it places every block. */
export function renderMarkdownBlocksWithLines(source: string): MarkdownBlock[] {
  const tokens = marked.lexer(source, { gfm: true });
  const starts = new Map<Token, number>();
  let line = 1;
  for (const token of tokens) {
    starts.set(token, line);
    line += newlines(token.raw);
  }
  // Reference links resolve against the definitions: a new definition must re-render the blocks.
  const links = Object.keys(tokens.links).length > 0 ? `${JSON.stringify(tokens.links)}\0` : "";
  return groupBlocks(tokens)
    .map((block): MarkdownBlock => {
      const first = block[0];
      const last = block[block.length - 1];
      const start = starts.get(first) ?? 1;
      return {
        html: renderBlock(block, links),
        lines: { start, end: linesOf(last.raw, starts.get(last) ?? start).end },
        itemLines: block.length === 1 && isList(first) ? listItemLines(first, start) : [],
      };
    })
    .filter((block) => block.html.trim() !== "");
}
