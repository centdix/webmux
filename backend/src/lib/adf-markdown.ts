import { isRecord } from "./type-guards";

/** Atlassian Document Format, the JSON Jira keeps rich text in, as Markdown for people and agents to read. A node
 *  type it does not know keeps its text. */

interface AdfNode {
  type: string;
  text: string;
  attrs: Record<string, unknown>;
  marks: AdfNode[];
  content: AdfNode[];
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

function renderText(node: AdfNode): string {
  const isCode = node.marks.some((mark) => mark.type === "code");
  const text = isCode ? wrapText(node.text, backtickFence(node.text, 1)) : node.text;
  // The link goes around the other marks: `[**text**](url)`.
  const marks = [...node.marks].sort((left, right) => Number(left.type === "link") - Number(right.type === "link"));
  return marks.reduce(applyMark, text);
}

function renderMedia(node: AdfNode): string {
  return `[attachment: ${stringAttr(node, "alt") || "file"}]`;
}

function renderInline(nodes: AdfNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return renderText(node);
        case "hardBreak":
          return "\n";
        case "inlineCard":
          return stringAttr(node, "url");
        case "mediaInline":
          return renderMedia(node);
        case "date": {
          const day = new Date(Number(stringAttr(node, "timestamp")));
          return Number.isNaN(day.getTime()) ? "" : day.toISOString().slice(0, 10);
        }
        default:
          // Mentions, emojis and status labels keep their text in an attribute.
          return node.text || stringAttr(node, "text") || stringAttr(node, "shortName") || renderInline(node.content);
      }
    })
    .join("");
}

/** The blocks of a list item under its marker, the lines after the first indented to stay in the item. */
function renderListItem(item: AdfNode, marker: string): string {
  const lines = renderBlocks(item.content, "\n").split("\n");
  const indent = " ".repeat(marker.length);
  return lines.map((line, index) => (index === 0 ? marker : line && indent) + line).join("\n");
}

function renderTable(table: AdfNode): string {
  const rows = table.content.map((row) => {
    const cells = row.content.map((cell) => renderBlocks(cell.content, "\n").replaceAll("|", "\\|"));
    return `| ${cells.join(" | ").replaceAll("\n", "<br>")} |`;
  });
  const columns = table.content[0]?.content.length ?? 0;
  return [...rows.slice(0, 1), `|${" --- |".repeat(columns)}`, ...rows.slice(1)].join("\n");
}

function renderTaskList(list: AdfNode): string {
  return list.content
    .map((item) => {
      // A nested list is a sibling of the item it belongs to.
      if (item.type === "taskList") return renderTaskList(item).replace(/^/gm, "  ");
      return `- [${stringAttr(item, "state") === "DONE" ? "x" : " "}] ${renderInline(item.content)}`;
    })
    .join("\n");
}

function renderBlock(node: AdfNode): string {
  switch (node.type) {
    case "paragraph":
      return renderInline(node.content);
    case "heading":
      return `${"#".repeat(Number(node.attrs.level) || 1)} ${renderInline(node.content)}`;
    case "codeBlock": {
      const code = node.content.map((child) => child.text).join("");
      const fence = backtickFence(code, 3);
      return `${fence}${stringAttr(node, "language")}\n${code}\n${fence}`;
    }
    case "bulletList":
    case "decisionList":
      return node.content.map((item) => renderListItem(item, "- ")).join("\n");
    case "orderedList": {
      const first = typeof node.attrs.order === "number" ? node.attrs.order : 1;
      return node.content.map((item, index) => renderListItem(item, `${first + index}. `)).join("\n");
    }
    case "taskList":
      return renderTaskList(node);
    case "blockquote":
      return renderBlocks(node.content).replace(/^/gm, "> ");
    case "rule":
      return "---";
    case "table":
      return renderTable(node);
    case "blockCard":
    case "embedCard":
      return stringAttr(node, "url");
    case "media":
      return renderMedia(node);
    case "expand":
    case "nestedExpand":
      return [stringAttr(node, "title"), renderBlocks(node.content)].filter(Boolean).join("\n\n");
    default:
      return node.content.length > 0 ? renderBlocks(node.content) : renderInline([node]);
  }
}

/** The content of a node: blocks, or the inline nodes some blocks hold directly, which stay on one line. */
function renderBlocks(nodes: AdfNode[], separator = "\n\n"): string {
  if (nodes.some((node) => INLINE_TYPES.has(node.type))) return renderInline(nodes);
  return nodes
    .map(renderBlock)
    .filter((block) => block.trim())
    .join(separator);
}

export function adfToMarkdown(document: unknown): string {
  const [root] = parseNodes([document]);
  return root ? renderBlocks(root.content) : "";
}
