// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { buildDocIndex, rangeToSpan, spanToRange } from "./markdown-review-dom";
import { renderMarkdownBlocks } from "./markdown";

function mount(markdown: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdownBlocks(markdown)
    .map((block) => `<div class="md-block">${block}</div>`)
    .join("");
  document.body.replaceChildren(root);
  return root;
}

const SAMPLE = [
  "# Plan",
  "",
  "Some **bold** text and a [link](https://example.com).",
  "",
  "- first item",
  "- second item",
  "",
  "## Code",
  "",
  "```ts",
  "if (x) {",
  "    run();",
  "}",
  "```",
].join("\n");

describe("buildDocIndex", () => {
  it("separates blocks with newlines, ignores markup whitespace and records headings", () => {
    const index = buildDocIndex(mount(SAMPLE));
    expect(index.text).toBe(
      "Plan\nSome bold text and a link.\nfirst item\nsecond item\nCode\nif (x) {\n    run();\n}\n",
    );
    expect(index.headings).toEqual([
      { start: 0, text: "Plan" },
      { start: index.text.indexOf("Code"), text: "Code" },
    ]);
  });
});

describe("rangeToSpan and spanToRange", () => {
  it("captures a selection across inline formatting and blocks", () => {
    const root = mount(SAMPLE);
    const index = buildDocIndex(root);
    const range = document.createRange();
    const bold = root.querySelector("strong")?.firstChild;
    const second = root.querySelectorAll("li")[1].firstChild;
    if (!bold || !second) throw new Error("fixture");
    range.setStart(bold, 2);
    range.setEnd(second, 6);
    const span = rangeToSpan(index, root, range);
    if (!span) throw new Error("no span");
    expect(index.text.slice(span.start, span.end)).toBe("ld text and a link.\nfirst item\nsecond");
  });

  it("maps element boundaries, as a triple click makes, to the block text", () => {
    const root = mount(SAMPLE);
    const index = buildDocIndex(root);
    const paragraph = root.querySelector("p");
    if (!paragraph) throw new Error("fixture");
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const span = rangeToSpan(index, root, range);
    if (!span) throw new Error("no span");
    expect(index.text.slice(span.start, span.end)).toBe("Some bold text and a link.");
  });

  it("clamps a selection that ends past the document, as a triple click on the last block does", () => {
    const root = mount(SAMPLE);
    const after = document.createElement("div");
    after.textContent = "controls";
    document.body.append(after);
    const index = buildDocIndex(root);
    const range = document.createRange();
    const code = root.querySelector("code");
    if (!code?.firstChild) throw new Error("fixture");
    range.setStart(code.firstChild, 0);
    range.setEnd(after, 0);
    const span = rangeToSpan(index, root, range);
    if (!span) throw new Error("no span");
    expect(index.text.slice(span.start, span.end)).toBe("if (x) {\n    run();\n}");
  });

  it("rejects selections outside the document and blank ones", () => {
    const root = mount(SAMPLE);
    const outside = document.createElement("p");
    outside.textContent = "elsewhere";
    document.body.append(outside);
    const index = buildDocIndex(root);
    const range = document.createRange();
    range.selectNodeContents(outside);
    expect(rangeToSpan(index, root, range)).toBeNull();
    const ul = root.querySelector("ul");
    if (!ul?.firstChild) throw new Error("fixture");
    range.setStart(ul.firstChild, 0);
    range.setEnd(ul.firstChild, 1);
    expect(rangeToSpan(index, root, range)).toBeNull();
  });

  it("builds a range covering exactly the span, keeping code indentation", () => {
    const root = mount(SAMPLE);
    const index = buildDocIndex(root);
    const start = index.text.indexOf("item\nsecond");
    expect(spanToRange(index, { start, end: start + "item\nsecond".length })?.toString()).toBe("item\nsecond");
    const code = index.text.indexOf("    run();");
    expect(spanToRange(index, { start: code, end: code + 10 })?.toString()).toBe("    run();");
  });
});
