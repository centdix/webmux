import type { AgentChatItem, AgentChatToolKind } from "./types";

/** A step of the agent's work: folded away once its turn is over. */
export type WorkItem = Extract<AgentChatItem, { type: "tool_call" | "subagent" | "thought" }>;

/** Where an item sits among its neighbours, work aside. */
export interface ItemPlace {
  /** A user message right after another one. */
  stacked: boolean;
  /** On the last of a run of agent messages, the whole reply's text: its copy action goes there. */
  replyText: string | null;
}

/** The place of an item rendered outside the timeline (a work step, a pinned request). */
export const loosePlace: ItemPlace = { stacked: false, replyText: null };

/** What the transcript renders, in order. `seq` is the first item's, to tell new rows from history. */
export type TimelineRow =
  | { kind: "item"; key: string; seq: number; item: AgentChatItem; place: ItemPlace }
  /** Consecutive work items. `fold` is the key of the fold row hiding them, null while their turn runs. */
  | { kind: "work"; key: string; seq: number; items: WorkItem[]; fold: string | null }
  /** "Worked · N steps": stands for the work group of a finished turn right after it. */
  | { kind: "fold"; key: string; seq: number; steps: number };

function isWork(item: AgentChatItem): item is WorkItem {
  return isStep(item) || item.type === "thought";
}

/** Groups consecutive work items, and folds each group in place unless its turn is `liveTurnId` (the running one).
 *  A subagent still working after its turn ended is not folded: it stands between the folds of its turn's other work
 *  until it reports. */
export function buildTimelineRows(items: AgentChatItem[], liveTurnId: string | null): TimelineRow[] {
  const messages = items.filter((item) => !isWork(item));
  const rows: TimelineRow[] = [];
  let group: Extract<TimelineRow, { kind: "work" }> | null = null;
  let groupFold: Extract<TimelineRow, { kind: "fold" }> | null = null;
  let groupTurn: string | null = null;
  let reply: string[] = [];
  let messageIndex = 0;
  for (const item of items) {
    if (!isWork(item)) {
      group = null;
      const before = messages[messageIndex - 1];
      const after = messages[messageIndex + 1];
      messageIndex++;
      if (item.type === "agent_message") reply.push(item.text);
      const endsReply = item.type === "agent_message" && after?.type !== "agent_message";
      const place = {
        stacked: item.type === "user_message" && before?.type === "user_message",
        replyText: endsReply ? reply.join("\n\n") : null,
      };
      if (item.type !== "agent_message" || endsReply) reply = [];
      rows.push({ kind: "item", key: item.id, seq: item.seq, item, place });
      continue;
    }
    const foldTurn = item.turnId === liveTurnId || (item.type === "subagent" && isLive(item)) ? null : item.turnId;
    // A fold is keyed by its group's last item: loading older history only grows a finished group at its front,
    // so a fold the user opened stays open.
    const foldKey = `fold:${foldTurn}:${item.id}`;
    if (group && groupTurn === foldTurn) {
      group.items.push(item);
      if (groupFold) {
        groupFold.steps++;
        groupFold.key = foldKey;
        group.fold = foldKey;
      }
      continue;
    }
    groupTurn = foldTurn;
    groupFold = foldTurn === null ? null : { kind: "fold", key: foldKey, seq: item.seq, steps: 1 };
    if (groupFold) rows.push(groupFold);
    group = { kind: "work", key: `work:${item.id}`, seq: item.seq, items: [item], fold: groupFold?.key ?? null };
    rows.push(group);
  }
  return rows;
}

function sameRow(a: TimelineRow, b: TimelineRow): boolean {
  if (a.kind === "item" && b.kind === "item") {
    return (
      a.item === b.item &&
      a.seq === b.seq &&
      a.place.stacked === b.place.stacked &&
      a.place.replyText === b.place.replyText
    );
  }
  if (a.kind === "work" && b.kind === "work") {
    return (
      a.seq === b.seq &&
      a.fold === b.fold &&
      a.items.length === b.items.length &&
      a.items.every((item, index) => item === b.items[index])
    );
  }
  if (a.kind === "fold" && b.kind === "fold") return a.seq === b.seq && a.steps === b.steps;
  return false;
}

/** `next`, with every row that did not change since `previous` swapped for its previous object:
 *  the transcript then re-renders only the rows that changed (while a reply streams in, its last). */
export function reuseRows(previous: TimelineRow[], next: TimelineRow[]): TimelineRow[] {
  const byKey = new Map(previous.map((row) => [row.key, row]));
  return next.map((row) => {
    const old = byKey.get(row.key);
    return old && sameRow(old, row) ? old : row;
  });
}

/** The seq of the last item in `rows`: what was already there when the chat loaded. */
export function lastSeq(rows: TimelineRow[]): number {
  const row = rows.at(-1);
  if (!row) return -1;
  return row.kind === "work" ? Math.max(...row.items.map((item) => item.seq)) : row.seq;
}

export type ToolIconName =
  "terminal" | "pen" | "eye" | "search" | "globe" | "brain" | "wrench" | "trash" | "move" | "list-checks" | "bot";

const toolIcons: Record<AgentChatToolKind, ToolIconName> = {
  execute: "terminal",
  edit: "pen",
  read: "eye",
  search: "search",
  fetch: "globe",
  think: "brain",
  delete: "trash",
  move: "move",
  switch_mode: "list-checks",
  other: "wrench",
};

export function toolIcon(kind: AgentChatToolKind): ToolIconName {
  return toolIcons[kind];
}

type Step = Extract<AgentChatItem, { type: "tool_call" | "subagent" }>;

export function isStep(item: AgentChatItem): item is Step {
  return item.type === "tool_call" || item.type === "subagent";
}

/** A tool call or a subagent still running. */
export function isLive(item: AgentChatItem): item is Step {
  return isStep(item) && (item.status === "pending" || item.status === "in_progress");
}

/** The title of what the agent is running right now in the turn `turnId`, if any: its last step still in flight. */
export function runningStepTitle(items: AgentChatItem[], turnId: string | null): string | null {
  return items.filter(isLive).findLast((step) => step.turnId === turnId)?.title ?? null;
}

/** `0:42`, `12:05`, `1:02:03`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}
