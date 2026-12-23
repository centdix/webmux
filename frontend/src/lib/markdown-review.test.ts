import { marked } from "marked";
import { describe, expect, it } from "vitest";
import {
  commentsAt,
  createAnchor,
  formatMarkdownReviewPrompt,
  formatReviewPrompt,
  groupMarkers,
  headingAt,
  locateAnchor,
  orderReviewEntries,
  trimSpan,
  type DocText,
} from "./markdown-review";
import type { MarkdownAnchor, MarkdownComment } from "./types";

function doc(text: string, headings: string[] = []): DocText {
  return { text, headings: headings.map((heading) => ({ start: text.indexOf(heading), text: heading })) };
}

function spanOf(text: string, quote: string, from = 0): { start: number; end: number } {
  const start = text.indexOf(quote, from);
  return { start, end: start + quote.length };
}

describe("locateAnchor", () => {
  it("finds a unique quote after text is inserted before it", () => {
    const before = doc("Intro\nWe will store tokens in localStorage.\nEnd");
    const anchor = createAnchor(before, spanOf(before.text, "store tokens"));
    const after = doc("Intro\nA brand new paragraph.\nWe will store tokens in localStorage.\nEnd");
    expect(locateAnchor(after, anchor)).toEqual(spanOf(after.text, "store tokens"));
  });

  it("tells repeated passages apart by their context", () => {
    const text = "Setup\nRun the tests.\nDeploy\nRun the tests.\nDone";
    const second = spanOf(text, "Run the tests.", 10);
    const anchor = createAnchor(doc(text, ["Setup", "Deploy"]), second);
    expect(locateAnchor(doc(text, ["Setup", "Deploy"]), anchor)).toEqual(second);
    const edited = "Setup\nRun the tests.\nDeploy\nFirst, a word.\nRun the tests.\nDone";
    expect(locateAnchor(doc(edited, ["Setup", "Deploy"]), anchor)).toEqual(spanOf(edited, "Run the tests.", 10));
  });

  it("grows the context until identical passages are told apart", () => {
    const text = "x\nsame\nsame\nsame";
    const last = { start: text.lastIndexOf("same"), end: text.length };
    const anchor = createAnchor(doc(text), last);
    expect(locateAnchor(doc(text), anchor)).toEqual(last);
  });

  it("returns null when the passage is gone", () => {
    const anchor = createAnchor(doc("Keep this. Drop that."), spanOf("Keep this. Drop that.", "Drop that"));
    expect(locateAnchor(doc("Keep this."), anchor)).toBeNull();
  });

  it("does not move a comment to another copy of the passage once its own is gone", () => {
    const before = doc("A\nTODO fix\nB\nTODO fix", ["A", "B"]);
    const anchor = createAnchor(before, spanOf(before.text, "TODO fix"));
    expect(locateAnchor(doc("A\ndone\nB\nTODO fix", ["A", "B"]), anchor)).toBeNull();
    const three = doc("A\nsame\nsame\nsame\nB", ["A", "B"]);
    const middle = createAnchor(three, spanOf(three.text, "same", 7));
    expect(locateAnchor(doc("A\nsame\nother\nB", ["A", "B"]), middle)).toBeNull();
  });

  it("flags a passage whose surroundings were both rewritten", () => {
    const anchor = createAnchor(doc("Before. Quote here. After."), spanOf("Before. Quote here. After.", "Quote here."));
    expect(locateAnchor(doc("Changed. Quote here. Different."), anchor)).toBeNull();
  });

  it("refuses to guess between equally good matches", () => {
    const anchor: MarkdownAnchor = { quote: "same", prefix: "", suffix: "\n", heading: null };
    expect(locateAnchor(doc("same\nsame\n"), anchor)).toBeNull();
  });

  it("matches multiline and Unicode quotes", () => {
    const text = "Titre\nÉtape un : café ☕\nÉtape deux 日本\nFin";
    const span = spanOf(text, "café ☕\nÉtape deux 日本");
    const anchor = createAnchor(doc(text), span);
    expect(anchor.quote).toBe("café ☕\nÉtape deux 日本");
    expect(locateAnchor(doc(`Nouveau\n${text}`), anchor)).toEqual(spanOf(`Nouveau\n${text}`, anchor.quote));
  });
});

describe("headingAt and trimSpan", () => {
  it("picks the last heading at or before a position", () => {
    const d = doc("A\ntext\nB\nmore", ["A", "B"]);
    expect(headingAt(d, 0)).toBe("A");
    expect(headingAt(d, d.text.indexOf("more"))).toBe("B");
    expect(headingAt(doc("no headings"), 3)).toBeNull();
  });

  it("drops surrounding whitespace and rejects blank spans", () => {
    expect(trimSpan(" \nhi \n", { start: 0, end: 6 })).toEqual({ start: 2, end: 4 });
    expect(trimSpan(" \n ", { start: 0, end: 3 })).toBeNull();
  });
});

describe("formatMarkdownReviewPrompt", () => {
  const auth: MarkdownAnchor = { quote: "We will store tokens.", prefix: "", suffix: "", heading: "Authentication" };
  const code: MarkdownAnchor = { quote: "if (x) {\n    run();\n}", prefix: "", suffix: "", heading: null };
  const NOTE = "(line numbers are for the file as it is now)";

  it("names the file and gives each comment the lines of its quote", () => {
    const prompt = formatMarkdownReviewPrompt("docs/plan.md", "", [
      { anchor: auth, text: "Use HTTP-only cookies?", lines: { start: 43, end: 43 } },
      { anchor: code, text: "Rename run.", lines: { start: 54, end: 58 } },
    ]);
    expect(prompt).toBe(
      [
        `Comments on docs/plan.md ${NOTE}:`,
        "[L43]\n```\nWe will store tokens.\n```\n\nUse HTTP-only cookies?",
        "[L54-58]\n```\nif (x) {\n    run();\n}\n```\n\nRename run.",
      ].join("\n\n"),
    );
  });

  it("puts the overall instruction first", () => {
    const prompt = formatMarkdownReviewPrompt("docs/plan.md", "  Revise the plan only.  ", [
      { anchor: auth, text: "Why?", lines: { start: 3, end: 3 } },
    ]);
    expect(prompt).toBe(
      `Revise the plan only.\n\nComments on docs/plan.md ${NOTE}:\n\n[L3]\n\`\`\`\nWe will store tokens.\n\`\`\`\n\nWhy?`,
    );
  });

  it("marks quotes no longer in the file and keeps Unicode while removing control characters", () => {
    const prompt = formatMarkdownReviewPrompt("a.md", "", [
      { anchor: { ...auth, quote: "café\n\nnext" }, text: "Plus de détails \x1B[31m日本", lines: null },
    ]);
    expect(prompt).toContain("\n\n[no longer in the file]\n```\ncafé\n\nnext\n```\n\nPlus de détails 日本");
    expect(prompt).not.toContain("\x1B");
  });
});

describe("formatReviewPrompt", () => {
  it.each([
    ["one line", "single"],
    ["several lines", "first\nsecond"],
    ["blank lines", "\nfirst\n\n   \nsecond"],
    ["markup", "<div>\n  <Foo />\n</div>"],
    ["Markdown", "# title\n- item\n> quote"],
    ["code fences", "```ts\nx\n```\n````"],
  ])("renders all the selected text, and only it, as code: %s", (_name, quote) => {
    const prompt = formatReviewPrompt("a.md", "", [{ location: "[L1]", quote, text: "Why?" }]);
    const root = document.createElement("div");
    root.innerHTML = marked.parse(prompt, { async: false });
    expect(root.querySelector("pre")?.textContent).toBe(`${quote}\n`);
    expect([...root.children].map((el) => el.tagName)).toEqual(["P", "P", "PRE", "P"]);
    expect(root.lastElementChild?.textContent).toBe("Why?");
  });
});

describe("orderReviewEntries, commentsAt and groupMarkers", () => {
  const comment = (id: string): MarkdownComment => ({
    id,
    anchor: { quote: id, prefix: "", suffix: "", heading: null },
    text: id,
    sendOriginal: false,
  });
  const spans = new Map([
    ["late", { start: 20, end: 30 }],
    ["gone", null],
    ["early", { start: 0, end: 10 }],
  ]);

  it("numbers comments in document order with changed ones last", () => {
    const entries = orderReviewEntries([comment("late"), comment("gone"), comment("early")], spans);
    expect(entries.map(({ comment, number, changed }) => [comment.id, number, changed])).toEqual([
      ["early", 1, false],
      ["late", 2, false],
      ["gone", 3, true],
    ]);
  });

  it("finds the comments covering a position, end excluded", () => {
    const entries = orderReviewEntries([comment("late"), comment("gone"), comment("early")], spans);
    expect(commentsAt(entries, spans, 5)).toEqual(["early"]);
    expect(commentsAt(entries, spans, 10)).toEqual([]);
    expect(commentsAt(entries, spans, 20)).toEqual(["late"]);
  });

  it("groups markers that would overlap", () => {
    const groups = groupMarkers(
      [
        { id: "c", number: 3, top: 100 },
        { id: "a", number: 1, top: 0 },
        { id: "b", number: 2, top: 10 },
      ],
      22,
    );
    expect(groups).toEqual([
      { ids: ["a", "b"], numbers: [1, 2], top: 0 },
      { ids: ["c"], numbers: [3], top: 100 },
    ]);
  });
});
