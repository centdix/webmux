import DOMPurify from "dompurify";
import { marked } from "marked";

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A" && node.hasAttribute("href")) {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

/** Markdown to HTML that is safe to `{@html}` (GFM, then sanitized), one string per top-level
 *  block: while a reply streams in, only its last block changes. */
export function renderMarkdownBlocks(source: string): string[] {
  return marked
    .lexer(source, { gfm: true })
    .filter((token) => token.type !== "space")
    .map((token) => DOMPurify.sanitize(marked.parser([token], { gfm: true, async: false })));
}
