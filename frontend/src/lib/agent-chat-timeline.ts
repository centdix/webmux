import type { AgentChatItem, AgentChatToolKind } from "./types";

/** A step of the agent's work: folded away once its turn is over. */
export type WorkItem = Extract<AgentChatItem, { type: "tool_call" | "thought" }>;

/** Where an item sits among its neighbours, work aside. */
export interface ItemPlace {
  /** A user message right after another one. */
  stacked: boolean;
  /** The last of a run of agent messages: the reply's copy action goes there. */
  endsReply: boolean;
}

/** What the transcript renders, in order. `seq` is the first item's, to tell new rows from history. */
export type TimelineRow =
  | { kind: "item"; key: string; seq: number; item: AgentChatItem; place: ItemPlace }
  /** Consecutive work items. `fold` is the key of the fold row hiding them, null while their turn runs. */
  | { kind: "work"; key: string; seq: number; items: WorkItem[]; fold: string | null }
  /** "Worked · N steps": stands for every work group of a finished turn, just before the first. */
  | { kind: "fold"; key: string; seq: number; steps: number };

function isWork(item: AgentChatItem): item is WorkItem {
  return item.type === "tool_call" || item.type === "thought";
}

/** Groups consecutive work items, and folds the work of every turn but `liveTurnId` (the running one). */
export function buildTimelineRows(items: AgentChatItem[], liveTurnId: string | null): TimelineRow[] {
  const steps = new Map<string, number>();
  for (const item of items) {
    if (isWork(item) && item.turnId !== null && item.turnId !== liveTurnId) {
      steps.set(item.turnId, (steps.get(item.turnId) ?? 0) + 1);
    }
  }

  const messages = items.filter((item) => !isWork(item));
  const rows: TimelineRow[] = [];
  const folded = new Set<string>();
  let group: Extract<TimelineRow, { kind: "work" }> | null = null;
  let messageIndex = 0;
  for (const item of items) {
    if (!isWork(item)) {
      group = null;
      const before = messages[messageIndex - 1];
      const after = messages[messageIndex + 1];
      messageIndex++;
      const place = {
        stacked: item.type === "user_message" && before?.type === "user_message",
        endsReply: item.type === "agent_message" && after?.type !== "agent_message",
      };
      rows.push({ kind: "item", key: item.id, seq: item.seq, item, place });
      continue;
    }
    const foldTurn = item.turnId !== null && item.turnId !== liveTurnId ? item.turnId : null;
    const fold = foldTurn === null ? null : `fold:${foldTurn}`;
    if (group && group.fold === fold) {
      group.items.push(item);
      continue;
    }
    if (foldTurn !== null && fold !== null && !folded.has(fold)) {
      folded.add(fold);
      rows.push({ kind: "fold", key: fold, seq: item.seq, steps: steps.get(foldTurn) ?? 0 });
    }
    group = { kind: "work", key: `work:${item.id}`, seq: item.seq, items: [item], fold };
    rows.push(group);
  }
  return rows;
}

export type ToolIconName =
  "terminal" | "pen" | "eye" | "search" | "globe" | "brain" | "wrench" | "trash" | "move" | "list-checks";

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

export function isLiveTool(item: AgentChatItem): boolean {
  return item.type === "tool_call" && (item.status === "pending" || item.status === "in_progress");
}

/** The title of the tool call the agent is running right now, if any: the last one still in flight. */
export function runningToolTitle(items: AgentChatItem[]): string | null {
  const tool = items.findLast(isLiveTool);
  return tool?.type === "tool_call" ? tool.title : null;
}

/** `0:42`, `12:05`, `1:02:03`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}
