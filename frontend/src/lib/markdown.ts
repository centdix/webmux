import DOMPurify from "dompurify";
import { marked, type Token } from "marked";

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

/** Markdown to HTML that is safe to `{@html}` (GFM, then sanitized), one string per top-level
 *  block: while a reply streams in, only its last block changes. Blocks that render to nothing
 *  (link definitions, comments) are left out. */
export function renderMarkdownBlocks(source: string): string[] {
  const tokens = marked.lexer(source, { gfm: true });
  // Reference links resolve against the definitions: a new definition must re-render the blocks.
  const links = Object.keys(tokens.links).length > 0 ? `${JSON.stringify(tokens.links)}\0` : "";
  return groupBlocks(tokens)
    .map((block) => renderBlock(block, links))
    .filter((html) => html.trim() !== "");
}
