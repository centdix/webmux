import { describe, expect, it } from "bun:test";
import { descriptionToMarkdown } from "../lib/adf-markdown";
import workItems from "./fixtures/jira/work-items.json";

interface Node {
  type: string;
  [field: string]: unknown;
}

const doc = (...content: Node[]): Node => ({ type: "doc", version: 1, content });
const text = (value: string, ...marks: Node[]): Node => ({ type: "text", text: value, marks });
const block = (type: string, ...content: Node[]): Node => ({ type, content });
const paragraph = (value: string): Node => block("paragraph", text(value));

/** What an agent reads. `jira-description.test.ts` in the frontend covers what the dashboard shows. */
const adfToMarkdown = (description: unknown): string => descriptionToMarkdown(description, "agent");

describe("adfToMarkdown", () => {
  it("keeps the links, lists and code of a ticket", () => {
    const ticket = workItems.find((item) => item.key === "ENG-123");
    expect(adfToMarkdown(ticket?.fields.description)).toBe(
      [
        "Signing in with an expired session redirects forever. See the [incident report](https://example.com/incidents/42).",
        "",
        "- Clear the stale cookie",
        "- Redirect to `/login` once",
        "",
        "```ts",
        "if (session.expired) {",
        '  return redirect("/login");',
        "}",
        "```",
      ].join("\n"),
    );
  });

  it("leaves typed text as it is", () => {
    const typed = "GET /users/<id> returns Promise<User>: see __init__\n- C:\\*.txt";
    expect(adfToMarkdown(doc(block("paragraph", text(typed), { type: "hardBreak" }, text("# done"))))).toBe(
      `${typed}\n# done`,
    );
    expect(adfToMarkdown(typed)).toBe(typed);
  });

  it("indents what belongs to a list item", () => {
    const list = {
      ...block(
        "orderedList",
        block("listItem", paragraph("Build"), block("bulletList", block("listItem", paragraph("both targets")))),
        block("listItem", paragraph("Run"), block("codeBlock", text("make\n\nmake test"))),
      ),
      attrs: { order: 9 },
    };
    expect(adfToMarkdown(doc(list))).toBe(
      ["9. Build", "   - both targets", "10. Run", "    ```", "    make", "", "    make test", "    ```"].join("\n"),
    );
  });

  it("renders headings, quotes, tasks and tables", () => {
    const task = (state: string, value: string): Node => ({ ...block("taskItem", text(value)), attrs: { state } });
    const row = (type: string, ...cells: string[]): Node =>
      block("tableRow", ...cells.map((cell) => block(type, paragraph(cell))));
    const markdown = adfToMarkdown(
      doc(
        { ...block("heading", text("Plan")), attrs: { level: 2 } },
        block("blockquote", paragraph("First"), paragraph("Second")),
        block("taskList", task("DONE", "Design"), block("taskList", task("TODO", "Review"))),
        block("table", row("tableHeader", "Name", "Type"), row("tableCell", "id", "a | b")),
      ),
    );
    expect(markdown).toBe(
      [
        "## Plan",
        "",
        "> First",
        "> ",
        "> Second",
        "",
        "- [x] Design",
        "  - [ ] Review",
        "",
        "| Name | Type |",
        "| --- | --- |",
        "| id | a \\| b |",
      ].join("\n"),
    );
  });

  it("keeps marks readable next to spaces, inside links and around backticks", () => {
    const link = { type: "link", attrs: { href: "https://example.com/a_(b)" } };
    const paragraphs = [
      block("paragraph", text("very ", { type: "strong" }), text("odd", { type: "em" }, { type: "underline" })),
      block("paragraph", text("the docs", link, { type: "strong" })),
      block("codeBlock", text("```\nnested\n```")),
    ];
    expect(adfToMarkdown(doc(...paragraphs))).toBe(
      ["**very** _odd_", "", "[**the docs**](<https://example.com/a_(b)>)", "", "````\n```\nnested\n```\n````"].join(
        "\n",
      ),
    );
  });

  it("keeps the text of the nodes it has no Markdown for", () => {
    const markdown = adfToMarkdown(
      doc(
        block(
          "paragraph",
          { type: "mention", attrs: { text: "@Dana" } },
          text(" moved it to "),
          { type: "status", attrs: { text: "BLOCKED" } },
          { type: "hardBreak" },
          { type: "inlineCard", attrs: { url: "https://example.com" } },
          text(" by "),
          { type: "date", attrs: { timestamp: "1798761600000" } },
        ),
        block("panel", paragraph("Careful"), paragraph("Twice")),
        { ...block("expand", paragraph("Hidden")), attrs: { title: "Details" } },
        block("mediaSingle", { type: "media", attrs: { alt: "login.png" } }),
        block("futureBlock", { type: "futureInline", text: "still here" }),
      ),
    );
    expect(markdown).toBe(
      [
        "@Dana moved it to BLOCKED\nhttps://example.com by 2027-01-01",
        "Careful",
        "Twice",
        "Details",
        "Hidden",
        "[attachment: login.png]",
        "still here",
      ].join("\n\n"),
    );
  });

  it("lists decisions, each on its own line", () => {
    const decision = (...content: Node[]): Node => ({
      ...block("decisionItem", ...content),
      attrs: { state: "DECIDED" },
    });
    const list = block(
      "decisionList",
      decision(text("Use "), text("Postgres", { type: "strong" }), text(", not SQLite")),
      decision(text("Ship on Friday")),
    );
    expect(adfToMarkdown(doc(list))).toBe("- Use **Postgres**, not SQLite\n- Ship on Friday");
  });

  it("keeps mixed inline content on one line in the blocks it does not know", () => {
    const mixed = [text("See "), text("the form", { type: "em" }), { type: "futureInline", text: " below" }];
    expect(
      adfToMarkdown(
        doc(
          block("mediaSingle", { type: "media", attrs: { alt: "login.png" } }, block("caption", ...mixed)),
          block("futureBlock", ...mixed),
        ),
      ),
    ).toBe("[attachment: login.png]\n\nSee _the form_ below\n\nSee _the form_ below");
  });

  it("shows where a file is attached inside a sentence", () => {
    const file = (attrs: Record<string, unknown>): Node => ({ type: "mediaInline", attrs });
    expect(
      adfToMarkdown(doc(block("paragraph", text("Logs: "), file({ alt: "server.log" }), text(" and "), file({})))),
    ).toBe("Logs: [attachment: server.log] and [attachment: file]");
  });

  it.each([[null], [undefined], [doc()], [doc(block("paragraph"))], [{ type: "doc", content: "text" }]])(
    "has nothing to show for %j",
    (document) => {
      expect(adfToMarkdown(document)).toBe("");
    },
  );
});
