// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { descriptionToMarkdown } from "../../../backend/src/lib/adf-markdown";
import workItems from "../../../backend/src/__tests__/fixtures/jira/work-items.json";
import { createJiraIssue } from "../test-fixtures/jira";
import { fromJiraIssue } from "./issues";
import IssueDetailDialog from "./IssueDetailDialog.svelte";
import JiraPanel from "./JiraPanel.svelte";

/** Jira's text through the server's converter and the dashboard's renderer. */

interface Node {
  type: string;
  [field: string]: unknown;
}

const LINE_BREAK: Node = { type: "hardBreak" };
const text = (value: string, ...marks: Node[]): Node => ({ type: "text", text: value, marks });
const block = (type: string, ...content: Node[]): Node => ({ type, content });
const paragraph = (value: string): Node => block("paragraph", text(value));
const doc = (...content: Node[]): Node => ({ type: "doc", version: 1, content });

function ticket(description: unknown) {
  return createJiraIssue("ENG-123", "Fix login", { description: descriptionToMarkdown(description, "renderer") });
}

/** The description as the detail dialog shows it. */
function show(description: unknown): HTMLElement {
  cleanup();
  render(IssueDetailDialog, {
    props: { issue: fromJiraIssue(ticket(description)), onassign: vi.fn(), onclose: vi.fn() },
  });
  const shown = screen.getByRole("dialog").querySelector<HTMLElement>(".markdown-prose");
  if (!shown) throw new Error("The dialog shows no description");
  return shown;
}

/** The text on screen: a line per `<br>`, and ordinary spaces. */
function visibleText(element: HTMLElement): string {
  const copy = element.cloneNode(true) as HTMLElement;
  for (const lineBreak of copy.querySelectorAll("br")) lineBreak.replaceWith("\n");
  return (copy.textContent ?? "").replaceAll("\u00a0", " ").replace(/^\n+|\s+$/g, "");
}

function tags(element: HTMLElement): string[] {
  return [...new Set([...element.querySelectorAll(":not(.md-block)")].map((child) => child.localName))].sort();
}

/** The one-line preview in the ticket list. */
function preview(description: unknown): string | null | undefined {
  cleanup();
  render(JiraPanel, {
    props: {
      projectName: "webmux",
      response: { availability: "ready", issues: [ticket(description)] },
      error: null,
      loading: false,
      collapsed: false,
      onretry: vi.fn(),
      onassign: vi.fn(),
      onselect: vi.fn(),
    },
  });
  return screen.getByText("Fix login").nextElementSibling?.textContent;
}

const TYPED = [
  "GET /users/<id> returns Promise<User>",
  "the __init__ method and *args, **kwargs",
  "<img src=https://example.com/x.png>",
  '<img src="https://example.com/x.png" onerror="alert(1)">',
  "![x](https://example.com/x.png) and [y](https://example.com)",
  "<script>alert(1)</script> <!-- hidden --> </p>",
  "https://example.com, www.example.com and dana@example.com",
  "[ref]: https://example.com",
  "&lt;b&gt; &amp; &copy; &#39;",
  "C:\\*.txt \\<b> \\\\server\\share\\",
  "`code` ``more`` ~~gone~~ ~x~",
  "# not a heading",
  "1. not a list",
  "2) not a list",
  "- not a list",
  "+ not a list",
  "> not a quote",
  "- [ ] not a task",
  "---",
  "===",
  "```js",
  "~~~",
  "| a | b |",
  "    indented,  then   spaced",
];

describe("a Jira description in the dashboard", () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement): void {
      this.open = true;
    };
  });
  afterEach(cleanup);

  it.each(TYPED)("shows %j as it was typed", (typed) => {
    for (const description of [doc(paragraph("Before"), paragraph(typed)), `Before\n${typed}`]) {
      const shown = show(description);
      expect(visibleText(shown).replace(/^Before\n/, "")).toBe(typed);
      expect(tags(shown).filter((tag) => tag !== "br")).toEqual(["p"]);
    }
    for (const place of ["heading", "blockquote", "panel", "bulletList", "table"]) {
      const cell = block(place === "table" ? "tableCell" : "listItem", paragraph(typed));
      const content = {
        heading: [text(typed)],
        blockquote: [paragraph(typed)],
        panel: [paragraph(typed)],
        bulletList: [cell],
        table: [block("tableRow", cell)],
      }[place] as Node[];
      const shown = show(doc(block(place, ...content)));
      expect([place, visibleText(shown).trim()]).toEqual([place, typed.trim()]);
      expect(shown.querySelector("img, script, a, em, strong, del, code, input")).toBeNull();
    }
  });

  it("keeps the line breaks, blank lines and indentation of a plain text description", () => {
    const typed = "  Steps:\n\n  - open `x`\n   1. <b>save</b>\n # done";
    expect(visibleText(show(`\n \n${typed}\n\n`))).toBe(typed);
  });

  it("keeps the line breaks typed in a paragraph, a heading, a list and a table", () => {
    const lines = [text("one"), LINE_BREAK, text("- two"), LINE_BREAK, LINE_BREAK, text("# three")];
    for (const description of [
      doc(block("paragraph", ...lines)),
      doc(block("heading", ...lines)),
      doc(block("bulletList", block("listItem", block("paragraph", ...lines)))),
      doc(block("table", block("tableRow", block("tableCell", block("paragraph", ...lines))))),
      doc(paragraph("one\n- two\n\n# three")),
    ]) {
      expect(visibleText(show(description))).toBe("one\n- two\n\n# three");
    }
  });

  it("shows real formatting next to any character", () => {
    const link = { type: "link", attrs: { href: 'https://example.com/a_(b)?x="1"&copy;=<2>' } };
    const shown = show(
      doc(
        block(
          "paragraph",
          text("un"),
          text("(believ)", { type: "strong" }),
          text("able", { type: "em" }),
          text("*bold", { type: "strong" }),
          text("both", { type: "strong" }, { type: "em" }),
          text(" a|`b`<i> ", { type: "code" }),
          text("old", { type: "strike" }),
          text("under", { type: "underline" }),
          text("H"),
          text("2", { type: "subsup", attrs: { type: "sub" } }),
          text("the [docs]", link, { type: "strong" }),
        ),
      ),
    );

    const marked = (tag: string): (string | null)[] =>
      [...shown.querySelectorAll(tag)].map((element) => element.textContent);
    expect(visibleText(shown)).toBe("un(believ)able*boldboth a|`b`<i> oldunderH2the [docs]");
    expect(marked("strong")).toEqual(["(believ)", "*bold", "both", "the [docs]"]);
    expect(marked("em")).toEqual(["able", "both"]);
    expect(marked("code")).toEqual([" a|`b`<i> "]);
    expect([marked("del"), marked("u"), marked("sub")]).toEqual([["old"], ["under"], ["2"]]);
    expect(shown.querySelector("a")).toHaveAttribute("href", link.attrs.href);
  });

  it("links cards, but not to a script", () => {
    const card = (url: string): Node => ({ type: "inlineCard", attrs: { url } });
    const shown = show(doc(block("paragraph", card("https://example.com/a_b_c"), card("javascript:alert(1)"))));

    expect([...shown.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["https://example.com/a_b_c", "https://example.com/a_b_c"],
      ["javascript:alert(1)", null],
    ]);
  });

  it("keeps lists, code and paragraphs apart inside list items and table cells", () => {
    const code = 'a \\| b\n  <img src="https://example.com/x.png">\n\n```';
    const parts = [
      paragraph("First"),
      paragraph("Second"),
      block("bulletList", block("listItem", paragraph("nested"))),
      { ...block("codeBlock", text(code)), attrs: { language: "`js" } },
    ];
    for (const [description, container] of [
      [doc(block("orderedList", block("listItem", ...parts))), "ol > li"],
      [doc(block("table", block("tableRow", block("tableCell", ...parts), block("tableCell")))), "td"],
    ] as const) {
      const shown = show(description).querySelector<HTMLElement>(container);
      expect([...(shown?.children ?? [])].map((child) => child.localName)).toEqual(["p", "p", "ul", "pre"]);
      expect(shown?.querySelector("pre")?.textContent?.trimEnd()).toBe(code);
      expect(shown?.querySelector("img")).toBeNull();
    }
  });

  it("shows attachments, mentions, statuses and titles as text", () => {
    const shown = show(
      doc(
        block(
          "paragraph",
          { type: "mention", attrs: { text: "@Dana_<b>" } },
          { type: "status", attrs: { text: " *NEW* " } },
          { type: "mediaInline", attrs: { alt: "<img src=x>.png" } },
        ),
        { ...block("expand", paragraph("Hidden")), attrs: { title: "# <i>More</i>" } },
      ),
    );
    expect(visibleText(shown)).toBe("@Dana_<b> *NEW* [attachment: <img src=x>.png]\n# <i>More</i>\nHidden");
    expect(tags(shown)).toEqual(["p"]);
  });

  it("shows a ticket with links, lists and code", () => {
    const shown = show(workItems.find((item) => item.key === "ENG-123")?.fields.description);

    expect(shown.querySelector("a")).toHaveAttribute("href", "https://example.com/incidents/42");
    expect([...shown.querySelectorAll("li")].map((item) => item.textContent?.trim())).toEqual([
      "Clear the stale cookie",
      "Redirect to /login once",
    ]);
    expect(shown.querySelector("li code")).toHaveTextContent("/login");
    expect(shown.querySelector("pre")).toHaveTextContent('if (session.expired) { return redirect("/login"); }');
  });

  it("previews the text on one line, without escapes or tags", () => {
    expect(preview(doc(paragraph(TYPED[0]), paragraph(TYPED[1])))).toBe(`${TYPED[0]} ${TYPED[1]}`);
    expect(preview(doc(block("paragraph", text("a "), text("b", { type: "strong" }), LINE_BREAK, text("<c>"))))).toBe(
      "a b <c>",
    );
    expect(preview("C:\\*.txt\n\n&amp; <img src=x>")).toBe("C:\\*.txt &amp; <img src=x>");
    expect(preview(doc({ ...block("codeBlock", text("a \\* <br>\n  b")), attrs: { language: "ts" } }))).toBe(
      "a \\* <br> b",
    );
  });
});
