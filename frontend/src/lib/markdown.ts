import DOMPurify from "dompurify";
import { marked } from "marked";

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A" && node.hasAttribute("href")) {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

/** Markdown to HTML that is safe to `{@html}`: GFM, then sanitized. */
export function renderMarkdown(source: string): string {
  const html = marked.parse(source, { gfm: true, async: false });
  return DOMPurify.sanitize(html);
}
