// @vitest-environment jsdom
import DOMPurify from "dompurify";
import { describe, expect, it, vi } from "vitest";
import { renderMarkdownBlocks, renderMarkdownBlocksWithLines } from "./markdown";

const renderMarkdown = (source: string): string => renderMarkdownBlocks(source).join("");

describe("renderMarkdown", () => {
  it("renders GFM table cells", () => {
    const html = renderMarkdown("| a | b |\n|---|---|\n| 1 | 2 |\n");
    expect(html).toContain("<th>a</th>");
    expect(html).toContain("<td>2</td>");
  });

  it("renders GFM headings and tables", () => {
    const html = renderMarkdown("# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n");
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<table>");
    expect(html).toContain("<th>a</th>");
    expect(html).toContain("<td>2</td>");
  });

  it("strips script tags and event handler attributes", () => {
    const html = renderMarkdown('<script>alert(1)</script>\n\n<img src="x" onerror="alert(2)">');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).toContain("<img");
  });

  it("splits the document into its top-level blocks", () => {
    expect(renderMarkdownBlocks("# Title\n\nSome *text*.\n\n- a\n- b\n")).toEqual([
      "<h1>Title</h1>\n",
      "<p>Some <em>text</em>.</p>\n",
      "<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n",
    ]);
  });

  it("opens links in a new tab with noopener noreferrer", () => {
    const html = renderMarkdown("[docs](https://example.com)");
    const link = new DOMParser().parseFromString(html, "text/html").querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("gives each block its source lines, and each top-level list item its own", () => {
    const source =
      "# Title\r\n\n\nPara one\nstill para\n\n- a\n  more a\n\n- b\n  - nested\n\n```\ncode\n```\n\n[x]: https://x";
    const blocks = renderMarkdownBlocksWithLines(source).map(({ lines, itemLines }) => ({ lines, itemLines }));
    expect(blocks).toEqual([
      { lines: { start: 1, end: 1 }, itemLines: [] },
      { lines: { start: 4, end: 5 }, itemLines: [] },
      {
        lines: { start: 7, end: 11 },
        itemLines: [
          { start: 7, end: 8 },
          { start: 10, end: 11 },
        ],
      },
      { lines: { start: 13, end: 15 }, itemLines: [] },
    ]);
  });

  it("keeps a raw HTML element spanning blank lines in one block", () => {
    const blocks = renderMarkdownBlocks(
      "Intro\n\n<details>\n<summary>More</summary>\n\nHidden **text**\n\n</details>\n\nAfter",
    );
    expect(blocks).toHaveLength(3);
    const details = new DOMParser().parseFromString(blocks[1] ?? "", "text/html").querySelector("details");
    expect(details?.querySelector("summary")?.textContent).toBe("More");
    expect(details?.querySelector("strong")?.textContent).toBe("text");
  });

  it("ends a raw HTML block on a closing tag inside a paragraph", () => {
    const blocks = renderMarkdownBlocks("<details>\n<summary>More</summary>\n\nHidden\n</details>\n\nAfter");
    expect(blocks).toHaveLength(2);
    expect(blocks[1]).toBe("<p>After</p>\n");
  });

  it("renders again only the block that changed", () => {
    renderMarkdownBlocks("First *cached* block.\n\nSecond");
    const sanitize = vi.spyOn(DOMPurify, "sanitize");
    expect(renderMarkdownBlocks("First *cached* block.\n\nSecond block")).toHaveLength(2);
    expect(sanitize).toHaveBeenCalledTimes(1);
    sanitize.mockRestore();
  });

  it("sanitizes a merged HTML block", () => {
    const html = renderMarkdown('<details>\n<summary>x</summary>\n\n<img src="x" onerror="alert(1)">\n\n</details>');
    expect(html).toContain("<img");
    expect(html).not.toContain("onerror");
  });

  it("leaves out blocks that render to nothing", () => {
    expect(renderMarkdownBlocks("See [docs].\n\n[docs]: https://example.com\n\n<!-- note -->")).toEqual([
      '<p>See <a href="https://example.com" target="_blank" rel="noopener noreferrer">docs</a>.</p>\n',
    ]);
  });

  it("re-renders a block once a later definition resolves its reference link", () => {
    expect(renderMarkdown("See [docs].")).not.toContain("<a");
    expect(renderMarkdown("See [docs].\n\n[docs]: https://example.com")).toContain('href="https://example.com"');
  });
});
