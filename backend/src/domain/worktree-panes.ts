import type { PaneSplit } from "./config";

/** A pane of a worktree's tmux window, as `list-panes` reports it. */
export interface WindowPane {
  paneId: string;
  /** The pane's window (`@N`); tmux never reuses one while its server runs. */
  windowId: string;
  index: number;
  left: number;
  top: number;
  width: number;
  height: number;
  /** The pane's `@wm_pane_id` label; null when unset. */
  label: string | null;
  /** The command `webmux pane add` started in the pane; null for every other pane. */
  command: string | null;
  dead: boolean;
  /** Exit status of a dead pane's process; null while it runs or when a signal ended it. */
  exitStatus: number | null;
  /** The pane's process, leader of its process group. */
  pid: number;
}

export type LabelledPane = WindowPane & { label: string };

/** A `webmux pane add` pane whose command exited: the pane closed itself once its output was saved to `buffer`. */
export interface ExitedPane {
  windowId: string;
  paneId: string;
  label: string;
  buffer: string;
}

/** Most `webmux pane add` panes the right-hand column holds. */
export const MAX_COLUMN_PANES = 4;
/** Width of the right-hand column when the first pane opens it. */
export const NEW_COLUMN_SIZE_PCT = 35;

export interface PanePlacement {
  target: string;
  split: PaneSplit;
  sizePct?: number;
}

export type AddPaneDecision =
  | { kind: "create" }
  | { kind: "replace"; pane: WindowPane }
  | { kind: "running"; pane: WindowPane }
  | { kind: "reserved" };

/** A labelled pane `webmux pane add` did not start: the profile's agent, shell, command panes. */
export function isProfilePane(pane: WindowPane): pane is LabelledPane {
  return pane.label !== null && pane.command === null;
}

/** The visible agent slot: the pane labelled with the profile's agent pane id. While an agent tab
 *  other than the root is shown, the slot holds that tab's unlabelled pane, at index 0. */
export function findAgentSlot(panes: WindowPane[], agentLabel: string): WindowPane | undefined {
  return panes.find((pane) => pane.label === agentLabel) ?? panes.find((pane) => pane.index === 0) ?? panes[0];
}

/** The pane of the root agent's TUI, which a switch to chat mode stops: the pane labelled `agentLabel`.
 *  A window built before panes had labels has none at all; its agent sits at `legacyIndex`, the index of
 *  the profile's agent template (null when the profile has none). Never another pane. */
export function findRootAgentPane(
  panes: WindowPane[],
  agentLabel: string,
  legacyIndex: number | null,
): WindowPane | undefined {
  const labelled = panes.find((pane) => pane.label === agentLabel);
  if (labelled || legacyIndex === null || panes.some((pane) => pane.label !== null)) return labelled;
  return panes.find((pane) => pane.index === legacyIndex);
}

/** The pane new `webmux pane add` panes open right of: the agent slot, or in chat mode (`agentLabel` null,
 *  no agent slot, D7) the window's first profile pane, else its first pane. */
export function findPaneAnchor(panes: WindowPane[], agentLabel: string | null): WindowPane | undefined {
  if (agentLabel !== null) return findAgentSlot(panes, agentLabel);
  const byIndex = [...panes].sort((a, b) => a.index - b.index);
  return byIndex.find(isProfilePane) ?? byIndex[0];
}

/** Labels `add` and `rm` refuse: the profile's pane ids, and any labelled pane `add` did not start. */
export function reservedPaneLabels(panes: WindowPane[], profilePaneIds: string[]): Set<string> {
  return new Set([...profilePaneIds, ...panes.filter(isProfilePane).map((pane) => pane.label)]);
}

export function decideAddPane(panes: WindowPane[], label: string, reserved: Set<string>): AddPaneDecision {
  if (reserved.has(label)) return { kind: "reserved" };
  const pane = panes.find((candidate) => candidate.label === label);
  if (!pane) return { kind: "create" };
  return pane.dead ? { kind: "replace", pane } : { kind: "running", pane };
}

/** The window's rightmost column, top to bottom. */
function rightmostColumn(panes: WindowPane[]): WindowPane[] {
  const left = Math.max(...panes.map((pane) => pane.left));
  return panes.filter((pane) => pane.left === left).sort((a, b) => a.top - b.top);
}

/** Where a new pane goes: a column right of the anchor (see {@link findPaneAnchor}), opened at {@link NEW_COLUMN_SIZE_PCT}
 *  of its width, then stacked under the column's bottom pane. */
export function planPanePlacement(
  panes: WindowPane[],
  anchor: WindowPane,
): { ok: true; data: PanePlacement } | { ok: false; error: string } {
  const column = rightmostColumn(panes);
  if (column[0].left <= anchor.left) {
    return { ok: true, data: { target: anchor.paneId, split: "right", sizePct: NEW_COLUMN_SIZE_PCT } };
  }
  if (column.filter((pane) => pane.command !== null).length >= MAX_COLUMN_PANES) {
    return {
      ok: false,
      error: `The pane column is full (${MAX_COLUMN_PANES} panes); rm one first`,
    };
  }
  return { ok: true, data: { target: column[column.length - 1].paneId, split: "bottom" } };
}

/** Heights that share the rightmost column evenly, for every pane but the bottom one (it takes the rest). */
export function planEvenColumnHeights(panes: WindowPane[]): Array<{ paneId: string; height: number }> {
  const column = rightmostColumn(panes);
  if (column.length < 2) return [];
  const last = column[column.length - 1];
  const total = last.top + last.height - column[0].top;
  // One border row between each pair of stacked panes.
  const height = Math.floor((total - (column.length - 1)) / column.length);
  return column.slice(0, -1).map((pane) => ({ paneId: pane.paneId, height }));
}

const DEAD_PANE_MESSAGE = /^Pane is dead\b(?: \(status (\d+))?/;

function trimmedLines(captured: string): string[] {
  const lines = captured.split("\n").map((line) => line.trimEnd());
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** The last `count` lines of a pane's capture, without trailing blank lines or tmux's own
 *  "Pane is dead" line under a dead pane's output. */
export function lastOutputLines(captured: string, dead: boolean, count: number): string[] {
  const lines = trimmedLines(captured);
  if (dead && DEAD_PANE_MESSAGE.test(lines[lines.length - 1] ?? "")) {
    lines.pop();
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  }
  return lines.slice(-count);
}

/** The exit status in tmux's "Pane is dead (status N, …)" line closing a dead pane's capture;
 *  null when a signal ended the command. */
export function deadPaneExitStatus(captured: string): number | null {
  const status = DEAD_PANE_MESSAGE.exec(trimmedLines(captured).at(-1) ?? "")?.[1];
  return status === undefined ? null : Number(status);
}

const EXITED_PANE_BUFFER_PREFIX = "wm-exited:";

/** The tmux buffer a `webmux pane add` pane saves its output to when its command exits, right
 *  before it closes. Keyed by window id, so a worktree window opened again never shows the
 *  output of the window it replaces. */
export function exitedPaneBufferName(windowId: string, paneId: string, label: string): string {
  return `${EXITED_PANE_BUFFER_PREFIX}${windowId}:${paneId}:${label}`;
}

function parseExitedPaneBuffer(buffer: string): ExitedPane | null {
  if (!buffer.startsWith(EXITED_PANE_BUFFER_PREFIX)) return null;
  const [windowId, paneId, label, ...rest] = buffer.slice(EXITED_PANE_BUFFER_PREFIX.length).split(":");
  if (!windowId || !paneId || !label || rest.length > 0) return null;
  return { windowId, paneId, label, buffer };
}

/** The exited panes of window `windowId`, one per label (tmux lists the newest buffer first),
 *  except labels a pane of the window still holds. */
export function exitedPanesOf(bufferNames: string[], windowId: string, panes: WindowPane[]): ExitedPane[] {
  const taken = new Set(panes.map((pane) => pane.label));
  const exited: ExitedPane[] = [];
  for (const entry of bufferNames.map(parseExitedPaneBuffer)) {
    if (!entry || entry.windowId !== windowId || taken.has(entry.label)) continue;
    taken.add(entry.label);
    exited.push(entry);
  }
  return exited;
}

/** Saved outputs `add` drops before it starts `label` in window `windowId`: that label's earlier
 *  runs, and every output of a window that no longer exists. */
export function exitedBuffersToDrop(
  bufferNames: string[],
  liveWindowIds: Set<string>,
  windowId: string,
  label: string,
): string[] {
  return bufferNames
    .map(parseExitedPaneBuffer)
    .filter((entry): entry is ExitedPane => entry !== null)
    .filter((entry) => !liveWindowIds.has(entry.windowId) || (entry.windowId === windowId && entry.label === label))
    .map((entry) => entry.buffer);
}

/** The command as one line for the pane option `ls` reads back (tabs and newlines would break the listing). */
export function paneCommandLabel(command: string): string {
  return command.replace(/[\t\r\n]+/g, " ");
}
