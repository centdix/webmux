import { isRecord } from "./type-guards";

/** Ticket descriptions as Markdown. They are plain text, or Atlassian Document Format, the JSON Jira keeps rich text
 *  in. A node type it does not know keeps its text. */

/** An agent reads the Markdown as it is, so typed text stays as typed. A renderer turns it into HTML, so typed text is
 *  escaped to show as typed. */
export type MarkdownReader = "agent" | "renderer";

interface AdfNode {
  type: string;
  text: string;
  attrs: Record<string, unknown>;
  marks: AdfNode[];
  content: AdfNode[];
}

/** What is written differently for each reader. */
interface Dialect {
  /** Text someone typed. */
  text(text: string): string;
  markedText(node: AdfNode): string;
  url(url: string): string;
  table(table: AdfNode): string;
  lineBreak: string;
  /** Between the blocks of a list item. */
  itemSeparator: string;
}

/** The nodes that are part of a line of text. */
const INLINE_TYPES = new Set([
  "text",
  "hardBreak",
  "mention",
  "emoji",
  "status",
  "date",
  "inlineCard",
  "mediaInline",
  "inlineExtension",
  "placeholder",
]);

function parseNodes(raw: unknown): AdfNode[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).map((node) => ({
    type: typeof node.type === "string" ? node.type : "",
    text: typeof node.text === "string" ? node.text : "",
    attrs: isRecord(node.attrs) ? node.attrs : {},
    marks: parseNodes(node.marks),
    content: parseNodes(node.content),
  }));
}

function stringAttr(node: AdfNode, name: string): string {
  const value = node.attrs[name];
  return typeof value === "string" ? value : "";
}

/** A run of backticks longer than any in `text`, so the text cannot close it. */
function backtickFence(text: string, minLength: number): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(minLength, longest + 1));
}

/** Markdown ignores a delimiter next to a space, so the spaces around the text stay outside. */
function wrapText(text: string, delimiter: string): string {
  const inner = text.trim();
  return inner ? text.replace(inner, () => `${delimiter}${inner}${delimiter}`) : text;
}

function applyMark(text: string, mark: AdfNode): string {
  switch (mark.type) {
    case "strong":
      return wrapText(text, "**");
    case "em":
      return wrapText(text, "_");
    case "strike":
      return wrapText(text, "~~");
    case "link": {
      const href = stringAttr(mark, "href");
      return `[${text}](${/[\s()]/.test(href) ? `<${href}>` : href})`;
    }
    default:
      return text;
  }
}

/** The link goes around the other marks: `[**text**](url)`. */
function linkLast(marks: AdfNode[]): AdfNode[] {
  return [...marks].sort((left, right) => Number(left.type === "link") - Number(right.type === "link"));
}

function renderText(node: AdfNode): string {
  const isCode = node.marks.some((mark) => mark.type === "code");
  const text = isCode ? wrapText(node.text, backtickFence(node.text, 1)) : node.text;
  return linkLast(node.marks).reduce(applyMark, text);
}

/** Typed text that Markdown and HTML show as it is: no syntax, no lost spaces, and on one line, since a new line could
 *  start a block. */
function escapeText(text: string): string {
  return text
    .replace(/[!-/:-@[-`{-~]/g, "\\$&")
    .replace(/(?<=\n) +| {2,}/g, (spaces) => "\u00a0".repeat(spaces.length))
    .replaceAll("\n", "<br>");
}

const MARK_TAGS = new Map([
  ["code", "code"],
  ["strong", "strong"],
  ["em", "em"],
  ["strike", "del"],
  ["underline", "u"],
  ["sub", "sub"],
  ["sup", "sup"],
]);

function linkTag(url: string, text: string): string {
  const href = url.replace(/[\s&"<>]/g, (char) => `&#${char.charCodeAt(0)};`);
  return `<a href="${href}">${text}</a>`;
}

/** Marks as HTML tags: Markdown ignores `**` and `_` next to some characters. */
function renderTaggedText(node: AdfNode): string {
  return linkLast(node.marks).reduce((text, mark) => {
    if (mark.type === "link") return linkTag(stringAttr(mark, "href"), text);
    const tag = MARK_TAGS.get(mark.type === "subsup" ? stringAttr(mark, "type") : mark.type);
    return tag ? `<${tag}>${text}</${tag}>` : text;
  }, escapeText(node.text));
}

function renderMedia(node: AdfNode, dialect: Dialect): string {
  return dialect.text(`[attachment: ${stringAttr(node, "alt") || "file"}]`);
}

function renderInline(nodes: AdfNode[], dialect: Dialect): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return dialect.markedText(node);
        case "hardBreak":
          return dialect.lineBreak;
        case "inlineCard":
          return dialect.url(stringAttr(node, "url"));
        case "mediaInline":
          return renderMedia(node, dialect);
        case "date": {
          const day = new Date(Number(stringAttr(node, "timestamp")));
          return Number.isNaN(day.getTime()) ? "" : day.toISOString().slice(0, 10);
        }
        default: {
          // Mentions, emojis and status labels keep their text in an attribute.
          const text = node.text || stringAttr(node, "text") || stringAttr(node, "shortName");
          return text ? dialect.text(text) : renderInline(node.content, dialect);
        }
      }
    })
    .join("");
}

/** The blocks of a list item under its marker, the lines after the first indented to stay in the item. */
function renderListItem(item: AdfNode, marker: string, dialect: Dialect): string {
  const lines = renderBlocks(item.content, dialect, dialect.itemSeparator).split("\n");
  const indent = " ".repeat(marker.length);
  return lines.map((line, index) => (index === 0 ? marker : line && indent) + line).join("\n");
}

function renderTable(table: AdfNode): string {
  const rows = table.content.map((row) => {
    const cells = row.content.map((cell) => renderBlocks(cell.content, AGENT, "\n").replaceAll("|", "\\|"));
    return `| ${cells.join(" | ").replaceAll("\n", "<br>")} |`;
  });
  const columns = table.content[0]?.content.length ?? 0;
  return [...rows.slice(0, 1), `|${" --- |".repeat(columns)}`, ...rows.slice(1)].join("\n");
}

/** A Markdown table only holds single lines. In an HTML one, a blank line after a tag starts Markdown again, so a cell
 *  can hold lists and code. */
function renderHtmlTable(table: AdfNode): string {
  const rows = table.content.map((row) => {
    const cells = row.content.map((cell) => {
      const tag = cell.type === "tableHeader" ? "th" : "td";
      return `<${tag}>\n\n${renderBlocks(cell.content, RENDERER)}\n\n</${tag}>`;
    });
    return `<tr>\n${cells.join("\n")}\n</tr>`;
  });
  return `<table>\n${rows.join("\n")}\n</table>`;
}

const AGENT: Dialect = {
  text: (text) => text,
  markedText: renderText,
  url: (url) => url,
  table: renderTable,
  lineBreak: "\n",
  itemSeparator: "\n",
};

const RENDERER: Dialect = {
  text: escapeText,
  markedText: renderTaggedText,
  url: (url) => url && linkTag(url, escapeText(url)),
  table: renderHtmlTable,
  lineBreak: "<br>",
  itemSeparator: "\n\n",
};

function renderTaskList(list: AdfNode, dialect: Dialect): string {
  return list.content
    .map((item) => {
      // A nested list is a sibling of the item it belongs to.
      if (item.type === "taskList") return renderTaskList(item, dialect).replace(/^/gm, "  ");
      return `- [${stringAttr(item, "state") === "DONE" ? "x" : " "}] ${renderInline(item.content, dialect)}`;
    })
    .join("\n");
}

function renderBlock(node: AdfNode, dialect: Dialect): string {
  switch (node.type) {
    case "paragraph":
      return renderInline(node.content, dialect);
    case "heading":
      return `${"#".repeat(Number(node.attrs.level) || 1)} ${renderInline(node.content, dialect)}`;
    case "codeBlock": {
      const code = node.content.map((child) => child.text).join("");
      const fence = backtickFence(code, 3);
      // A backtick or a line break after the fence would end the block.
      return `${fence}${stringAttr(node, "language").replace(/[`\s]/g, "")}\n${code}\n${fence}`;
    }
    case "bulletList":
    case "decisionList":
      return node.content.map((item) => renderListItem(item, "- ", dialect)).join("\n");
    case "orderedList": {
      const first = typeof node.attrs.order === "number" ? node.attrs.order : 1;
      return node.content.map((item, index) => renderListItem(item, `${first + index}. `, dialect)).join("\n");
    }
    case "taskList":
      return renderTaskList(node, dialect);
    case "blockquote":
      return renderBlocks(node.content, dialect).replace(/^/gm, "> ");
    case "rule":
      return "---";
    case "table":
      return dialect.table(node);
    case "blockCard":
    case "embedCard":
      return dialect.url(stringAttr(node, "url"));
    case "media":
      return renderMedia(node, dialect);
    case "expand":
    case "nestedExpand":
      return [dialect.text(stringAttr(node, "title")), renderBlocks(node.content, dialect)]
        .filter(Boolean)
        .join("\n\n");
    default:
      return node.content.length > 0 ? renderBlocks(node.content, dialect) : renderInline([node], dialect);
  }
}

/** The content of a node: blocks, or the inline nodes some blocks hold directly, which stay on one line. */
function renderBlocks(nodes: AdfNode[], dialect: Dialect, separator = "\n\n"): string {
  if (nodes.some((node) => INLINE_TYPES.has(node.type))) return renderInline(nodes, dialect);
  return nodes
    .map((node) => renderBlock(node, dialect))
    .filter((block) => block.trim())
    .join(separator);
}

/** Without the blank lines and spaces around the text. The first line keeps its indentation. */
function trimBlank(text: string): string {
  return text.replace(/^\s*\n|\s+$/g, "");
}

export function descriptionToMarkdown(description: unknown, reader: MarkdownReader): string {
  const dialect = reader === "agent" ? AGENT : RENDERER;
  if (typeof description === "string") return dialect.text(trimBlank(description));
  const [root] = parseNodes([description]);
  return root ? trimBlank(renderBlocks(root.content, dialect)) : "";
}
