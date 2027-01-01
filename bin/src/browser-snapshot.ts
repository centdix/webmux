/** The parts of a DevTools `Accessibility.AXNode` the outline reads. */
export interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: { name: string; value: { value?: unknown } }[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

/** One line of the outline, with the lines below it. */
interface Item {
  line: string;
  children: Item[];
  /** Set when the item is plain text, unquoted. */
  text?: string;
  /** Flows with its siblings, like text and links in a sentence. */
  inline: boolean;
  /** Never shares a line: one of several rows or list items. */
  standalone?: boolean;
}

/** Small enough for an agent to read in one go. */
const MAX_CHARS = 30_000;
const MAX_NAME_CHARS = 200;
/** Longest line that elements without text between them are gathered on. */
const MAX_JOINED_CHARS = 200;

/** Chrome's own bookkeeping, or children that repeat their parent's value. */
const SKIPPED_ROLES = new Set(["InlineTextBox", "ListMarker", "MenuListPopup"]);

/** Nodes without a line of their own, whose content flows with what surrounds them. */
const INLINE_ROLES = new Set([
  "none",
  "strong",
  "emphasis",
  "code",
  "mark",
  "time",
  "abbr",
  "subscript",
  "superscript",
  "insertion",
  "deletion",
]);

/** Worth a line even without a name. Every other unnamed node only contributes its content. */
const STRUCTURAL_ROLES = new Set([
  "alert",
  "alertdialog",
  "article",
  "banner",
  "complementary",
  "contentinfo",
  "dialog",
  "form",
  "grid",
  "Iframe",
  "listbox",
  "listitem",
  "main",
  "menu",
  "menubar",
  "navigation",
  "radiogroup",
  "row",
  "search",
  "status",
  "table",
  "tablist",
  "tabpanel",
  "toolbar",
  "tree",
  "treegrid",
]);

/** Get a ref even when the keyboard cannot reach them. */
const INTERACTIVE_ROLES = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

/** Named after their own content, which is shown anyway. */
const CONTENT_NAMED_ROLES = new Set([
  "cell",
  "gridcell",
  "columnheader",
  "rowheader",
  "LayoutTable",
  "LayoutTableRow",
  "LayoutTableCell",
]);

function clean(value: unknown): string {
  return value === undefined || value === null ? "" : String(value).replace(/\s+/g, " ").trim();
}

function quote(text: string): string {
  return JSON.stringify(text.length > MAX_NAME_CHARS ? `${text.slice(0, MAX_NAME_CHARS)}…` : text);
}

function textItem(text: string): Item {
  return { line: "", children: [], text, inline: true };
}

/** Joins neighboring pieces of text, which Chrome splits at every tag, and drops the blank ones. */
function mergeText(items: Item[]): Item[] {
  const merged: Item[] = [];
  for (const item of items) {
    const last = merged.at(-1);
    if (item.text !== undefined && item.inline && last?.text !== undefined && last.inline) {
      merged[merged.length - 1] = textItem(last.text + item.text);
    } else merged.push(item);
  }
  return merged.flatMap((item) => {
    if (item.text === undefined) return [item];
    const text = clean(item.text);
    return text ? [{ ...item, text, line: JSON.stringify(text) }] : [];
  });
}

/** The items on one line, or null when they need their own. */
function joinLine(items: Item[]): string | null {
  if (items.some((item) => item.children.length > 0 || item.standalone)) return null;
  if (items.length > 1 && items.some((item) => !item.inline)) return null;
  const line = items.map((item) => item.line).join(" ");
  const isProse = items.some((item) => item.text !== undefined);
  return isProse || items.length < 2 || line.length <= MAX_JOINED_CHARS ? line : null;
}

function stateLabels(properties: Map<string, unknown>): string[] {
  const labels: string[] = [];
  for (const name of ["checked", "pressed"]) {
    const value = String(properties.get(name));
    if (value === "true") labels.push(name);
    if (value === "mixed") labels.push("mixed");
  }
  if (properties.has("expanded")) labels.push(properties.get("expanded") ? "expanded" : "collapsed");
  for (const name of ["selected", "focused", "disabled", "readonly"]) if (properties.get(name)) labels.push(name);
  if (properties.get("invalid") === "true") labels.push("invalid");
  return labels;
}

class Outline {
  private readonly nodes: Map<string, AxNode>;

  constructor(nodes: AxNode[]) {
    this.nodes = new Map(nodes.map((node) => [node.nodeId, node]));
  }

  /** `said` is what the closest ancestor's own line already tells, when it comes from that ancestor's content. */
  children(node: AxNode, said: string): Item[] {
    return (node.childIds ?? []).flatMap((id) => {
      const child = this.nodes.get(id);
      return child ? this.items(child, said) : [];
    });
  }

  private items(node: AxNode, said: string): Item[] {
    const role = node.ignored ? "none" : String(node.role?.value ?? "none");
    if (SKIPPED_ROLES.has(role)) return [];
    if (INLINE_ROLES.has(role)) return this.children(node, said);
    if (role === "LineBreak") return [textItem(" ")];
    if (role === "StaticText") {
      const text = String(node.name?.value ?? "");
      return said.includes(clean(text)) ? [] : [textItem(text)];
    }
    if (role === "row") return this.row(node);

    const properties = new Map((node.properties ?? []).map(({ name, value }) => [name, value.value]));
    const disabled = properties.get("disabled") === true;
    const actionable = !disabled && (INTERACTIVE_ROLES.has(role) || properties.get("focusable") === true);
    const name = CONTENT_NAMED_ROLES.has(role) ? "" : clean(node.name?.value);
    const value = clean(node.value?.value);
    const named = name !== "" && name !== said;

    if (role === "image") return named && !said.includes(name) ? [this.leaf(`image ${quote(name)}`)] : [];
    if (!actionable && !disabled && !name && !value && !STRUCTURAL_ROLES.has(role)) {
      return this.content(role, node, said);
    }
    if (role === "generic" && !actionable) {
      // Named by a tooltip, which matters only when there is nothing else.
      const content = this.content(role, node, said);
      if (content.length > 0) return content;
    }

    const head = [this.roleLabel(role, properties)];
    if (named) head.push(quote(name));
    if (value && value !== name) head.push(`value=${quote(value)}`);
    // An icon without a label: where it leads is all there is to tell.
    if (role === "link" && !name) head.push(`url=${quote(clean(properties.get("url")))}`);
    head.push(...stateLabels(properties).map((label) => `[${label}]`));
    if (actionable && node.backendDOMNodeId !== undefined) head.push(`[ref=${node.backendDOMNodeId}]`);

    const ownContent = INTERACTIVE_ROLES.has(role) || role === "heading" || value !== "";
    const children = mergeText(this.children(node, ownContent ? `${name} ${value}`.trim() : ""));
    const line = head.join(" ");
    if (children.length === 0) {
      const inline = actionable || disabled;
      return role === "listitem" ? [] : [{ line, children, inline }];
    }
    const joined = joinLine(children);
    if (role === "listitem") {
      const [first, ...rest] = children;
      if (joined !== null) return [{ line: `- ${joined}`, children: [], inline: false, standalone: true }];
      if (!first || first.children.length > 0 || first.standalone) {
        return [{ line, children, inline: false, standalone: true }];
      }
      return [{ line: `- ${first.line}`, children: rest, inline: false, standalone: true }];
    }
    if (joined !== null) return [{ line: `${line}: ${joined}`, children: [], inline: false }];
    return [{ line, children, inline: false }];
  }

  private leaf(line: string): Item {
    return { line, children: [], inline: true };
  }

  private roleLabel(role: string, properties: Map<string, unknown>): string {
    if (role === "heading") return `h${properties.get("level") ?? ""}`;
    return role === "listitem" ? "-" : role;
  }

  /** A node that only matters for its content, such as a paragraph or a div. */
  private content(role: string, node: AxNode, said: string): Item[] {
    let items = this.children(node, said);
    // The control inside already has the label as its name.
    if (role === "LabelText" && items.some((item) => item.text === undefined)) {
      items = items.filter((item) => item.text === undefined);
    }
    if (role === "paragraph") items = items.map((item) => ({ ...item, inline: true }));
    items = mergeText(items);
    const joined = items.length > 0 ? joinLine(items) : null;
    if (joined === null) return items;
    return [{ line: joined, children: [], text: items.length === 1 ? items[0]?.text : undefined, inline: false }];
  }

  /** A table row on one line, empty cells included so that the columns line up. */
  private row(node: AxNode): Item[] {
    const cells = (node.childIds ?? []).flatMap((id) => {
      const cell = this.nodes.get(id);
      return cell ? [mergeText(this.items(cell, ""))] : [];
    });
    const items = cells.flat();
    if (items.length === 0) return [];
    if (items.some((item) => item.children.length > 0))
      return [{ line: "row", children: items, inline: false, standalone: true }];
    const line = cells.map((cell) => cell.map((item) => item.line).join(" ")).join(" | ");
    return [{ line: `row: ${line}`.trimEnd(), children: [], inline: false, standalone: true }];
  }
}

function printItems(items: Item[], depth: number, lines: string[]): void {
  for (const { line, children } of items) {
    lines.push("  ".repeat(depth) + line);
    printItems(children, depth + 1, lines);
  }
}

/** The outline of `Accessibility.getFullAXTree`: what the page says, and a ref for everything that can be acted on. */
export function formatSnapshot(nodes: AxNode[], { full = false }: { full?: boolean } = {}): string {
  const [root] = nodes;
  if (!root) return "";
  const url = root.properties?.find(({ name }) => name === "url")?.value.value;
  const lines = [`page ${quote(clean(root.name?.value))} ${clean(url)}`.trim()];
  printItems(mergeText(new Outline(nodes).children(root, "")), 0, lines);
  const text = lines.join("\n");
  if (full || text.length <= MAX_CHARS) return text;
  const end = text.lastIndexOf("\n", MAX_CHARS);
  const shown = text.slice(0, end === -1 ? MAX_CHARS : end);
  const hidden = lines.length - shown.split("\n").length;
  return `${shown}\n… ${hidden} more lines. Search them in the script: tab.snapshot({ full: true }) returns everything.`;
}
