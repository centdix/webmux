// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { renderMarkdownBlocks } from "./markdown";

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
});
