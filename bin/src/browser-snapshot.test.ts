import { describe, expect, it } from "bun:test";
import { formatSnapshot, type AxNode } from "./browser-snapshot";

interface Tree {
  role: string;
  name?: string;
  value?: string;
  ignored?: boolean;
  properties?: Record<string, unknown>;
  children?: (Tree | string)[];
}

/** Flattens a tree the way Chrome reports it: each text is a StaticText with its InlineTextBox. */
function axNodes(tree: Tree): AxNode[] {
  const nodes: AxNode[] = [];
  const add = ({ role, name, value, ignored, properties = {}, children = [] }: Tree): string => {
    const id = nodes.length + 1;
    const node: AxNode = {
      nodeId: String(id),
      backendDOMNodeId: id,
      ignored,
      role: { value: role },
      name: { value: name },
      value: { value },
      properties: Object.entries(properties).map(([key, item]) => ({ name: key, value: { value: item } })),
    };
    nodes.push(node);
    node.childIds = children.map((child) =>
      add(
        typeof child === "string"
          ? { role: "StaticText", name: child, children: [{ role: "InlineTextBox", name: child }] }
          : child,
      ),
    );
    return node.nodeId;
  };
  add(tree);
  return nodes;
}

const focusable = { focusable: true };
const link = (name: string): Tree => ({ role: "link", name, properties: focusable, children: [name] });

describe("formatSnapshot", () => {
  it("keeps what the page says and what can be acted on, each thing once", () => {
    const nodes = axNodes({
      role: "RootWebArea",
      name: "Shop",
      properties: { focusable: true, url: "http://x/" },
      children: [
        { role: "heading", name: "Orders today", properties: { level: 1 }, children: ["Orders ", link("today")] },
        {
          role: "paragraph",
          children: ["Read the ", link("docs"), " for ", { role: "none", ignored: true, children: ["more"] }, " info."],
        },
        { role: "paragraph", children: ["Total:", " ", "42", " ", "items"] },
        {
          role: "list",
          children: [
            { role: "listitem", children: ["Plain"] },
            { role: "listitem", name: "First result", properties: focusable, children: ["Tea"] },
          ],
        },
        {
          role: "LabelText",
          children: [
            "Email",
            {
              role: "textbox",
              name: "Email",
              value: "a@b.c",
              properties: { ...focusable, invalid: "true" },
              children: [{ role: "generic", children: ["a@b.c"] }],
            },
          ],
        },
        { role: "checkbox", name: "Agree", properties: { ...focusable, checked: "true" } },
        { role: "button", name: "Pay", properties: { disabled: true }, children: ["Pay"] },
        {
          role: "generic",
          children: [
            { role: "generic", children: ["Total"] },
            { role: "image", name: "" },
          ],
        },
        {
          role: "table",
          children: [
            {
              role: "row",
              name: "Tea Edit",
              properties: { ...focusable, selected: true },
              children: [
                { role: "cell", name: "Tea", children: ["Tea"] },
                { role: "cell" },
                { role: "cell", name: "Edit", children: [{ role: "button", name: "Edit", children: ["Edit"] }] },
              ],
            },
          ],
        },
      ],
    });
    expect(formatSnapshot(nodes).replace(/ref=\d+/g, "ref")).toBe(
      [
        'page "Shop" http://x/',
        'h1 "Orders today": link "today" [ref]',
        '"Read the" link "docs" [ref] "for more info."',
        '"Total: 42 items"',
        '- "Plain"',
        '- "First result" [ref]: "Tea"',
        'textbox "Email" value="a@b.c" [invalid] [ref]',
        'checkbox "Agree" [checked] [ref]',
        'button "Pay" [disabled]',
        '"Total"',
        "table",
        '  row [selected] [ref]: "Tea" |  | button "Edit" [ref]',
      ].join("\n"),
    );
  });

  it("cuts a long outline at a line, unless asked for all of it", () => {
    const children = Array.from({ length: 5000 }, (_, i): Tree => ({ role: "button", name: `Button ${i}` }));
    const nodes = axNodes({ role: "RootWebArea", name: "Big", children });
    const lines = formatSnapshot(nodes).split("\n");
    expect(lines.join("\n").length).toBeLessThan(31_000);
    expect(lines.at(-2)).toMatch(/^button "Button \d+" \[ref=\d+\]$/);
    expect(lines.at(-1)).toContain(`${5001 - (lines.length - 1)} more lines`);
    expect(formatSnapshot(nodes, { full: true }).split("\n")).toHaveLength(5001);
  });
});
