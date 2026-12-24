/** Draws a two-pane tmux-like screen (agent on the left, shell on the right) as ANSI text. */
export type Seg = [style: string, text: string];
export type Line = Seg[];

export const S = {
  plain: "",
  dim: "38;2;139;148;158",
  bold: "1",
  green: "38;2;63;185;80",
  red: "38;2;248;81;73",
  blue: "38;2;88;166;255",
  orange: "38;2;217;119;87",
  yellow: "38;2;210;153;34",
  purple: "38;2;167;139;250",
  add: "48;2;18;50;32;38;2;200;240;210",
  del: "48;2;62;24;28;38;2;245;205;205",
  user: "48;2;33;38;45;38;2;230;237;243",
} as const;

export const t = (text: string, style: string = S.plain): Line => [[style, text]];

function fit(line: Line, width: number): string {
  let left = width;
  let out = "";
  let last = "";
  for (const [style, text] of line) {
    if (left <= 0) break;
    const chars = [...text].slice(0, left);
    left -= chars.length;
    out += `\x1b[0m${style ? `\x1b[${style}m` : ""}${chars.join("")}`;
    last = style;
  }
  // Added and removed lines keep their background up to the pane edge.
  const fill = last === S.add || last === S.del || last === S.user ? `\x1b[${last}m` : "\x1b[0m";
  return `${out}${fill}${" ".repeat(Math.max(0, left))}\x1b[0m`;
}

export interface Screen {
  /** The agent pane; null in chat mode, where the window only holds command panes. */
  agent: { body: Line[]; spinner: string | null; input: string; hint: Line } | null;
  /** The command pane `webmux pane add` opened; null while there is none. */
  pane: Line[] | null;
}

const NEW_COLUMN_SHARE = 0.35;

function agentLines(agent: NonNullable<Screen["agent"]>, width: number, rows: number): Line[] {
  const rule = t("─".repeat(width), S.dim);
  const tail: Line[] = [
    ...(agent.spinner ? [[], [[S.orange, agent.spinner]] as Line, []] : [[]]),
    rule,
    [
      [S.plain, "> "],
      [S.plain, agent.input],
    ],
    rule,
    agent.hint,
  ];
  const body = agent.body.slice(-(rows - tail.length));
  return [...body, ...tail];
}

export function drawScreen(screen: Screen, cols: number, rows: number): string {
  const { agent, pane } = screen;
  const right = pane ? (agent ? Math.floor(cols * NEW_COLUMN_SHARE) : cols) : 0;
  const left = agent ? cols - (pane ? right + 1 : 0) : 0;
  const leftLines = agent ? agentLines(agent, left, rows) : [];
  const paneLines = pane?.slice(-rows) ?? [];
  let out = "\x1b[?25l\x1b[H";
  for (let row = 0; row < rows; row++) {
    if (agent) out += fit(leftLines[row] ?? [], left);
    if (agent && pane) out += `\x1b[${S.dim}m│\x1b[0m`;
    if (pane) out += fit(paneLines[row] ?? [], right);
    if (row < rows - 1) out += "\r\n";
  }
  return out;
}
