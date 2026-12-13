import type {
  AgentChatCommand,
  AgentChatElicitationContent,
  AgentChatElicitationField,
  AgentChatElicitationValue,
  AgentChatEvent,
  AgentChatHistoryResponse,
  AgentChatItem,
  AgentChatPermissionOption,
  AgentChatSendMode,
  AgentChatSession,
  AgentChatSnapshot,
} from "./types";

/** A permission or question still waiting for the user. */
export function isPendingRequest(item: AgentChatItem): boolean {
  return (item.type === "permission_request" || item.type === "elicitation") && item.status === "pending";
}

function upsertBySeq(items: AgentChatItem[], item: AgentChatItem): AgentChatItem[] {
  const index = items.findIndex((entry) => entry.id === item.id);
  if (index !== -1) return items.with(index, item);
  const insertAt = items.findIndex((entry) => entry.seq > item.seq);
  return insertAt === -1 ? [...items, item] : items.toSpliced(insertAt, 0, item);
}

function applyItem(state: AgentChatSnapshot, item: AgentChatItem): AgentChatSnapshot {
  const pending = isPendingRequest(item)
    ? upsertBySeq(state.pending, item)
    : state.pending.filter((entry) => entry.id !== item.id);
  // An update to an item older than the loaded page would leave a hole: the history page brings it.
  const first = state.items[0];
  const beforePage =
    state.hasMore && first !== undefined && item.seq < first.seq && !state.items.some((e) => e.id === item.id);
  return { ...state, pending, items: beforePage ? state.items : upsertBySeq(state.items, item) };
}

function appendText(items: AgentChatItem[], itemId: string, delta: string): AgentChatItem[] {
  const index = items.findIndex((entry) => entry.id === itemId);
  const item = items[index];
  if (!item || (item.type !== "agent_message" && item.type !== "thought")) return items;
  return items.with(index, { ...item, text: item.text + delta });
}

/** The client's chat after one stream event. A snapshot replaces everything (a reloaded session
 *  starts a new epoch, its seqs start over); other events before the first snapshot are dropped. */
export function applyAgentChatEvent(state: AgentChatSnapshot | null, event: AgentChatEvent): AgentChatSnapshot | null {
  if (event.type === "snapshot") return event.snapshot;
  if (!state) return null;
  switch (event.type) {
    case "item":
      return applyItem(state, event.item);
    case "text_delta": {
      const items = appendText(state.items, event.itemId, event.delta);
      return items === state.items ? state : { ...state, items };
    }
    case "session":
      return { ...state, session: event.session };
    case "subagent_item":
    case "subagent_text_delta":
      return state;
  }
}

/** The steps the client holds of each subagent, by the id of the tool call that launched it. */
export type SubagentSteps = Record<string, AgentChatItem[]>;

/** The subagents' steps after one stream event. A snapshot starts over: its seqs may be another epoch's. */
export function applySubagentEvent(steps: SubagentSteps, event: AgentChatEvent): SubagentSteps {
  switch (event.type) {
    case "snapshot":
      return {};
    case "subagent_item":
      return { ...steps, [event.parentToolCallId]: upsertBySeq(steps[event.parentToolCallId] ?? [], event.item) };
    case "subagent_text_delta": {
      const current = steps[event.parentToolCallId];
      return current ? { ...steps, [event.parentToolCallId]: appendText(current, event.itemId, event.delta) } : steps;
    }
    default:
      return steps;
  }
}

/** A fetched page of a subagent's steps merged with the ones the stream brought meanwhile, which are newer. */
export function mergeSubagentPage(current: AgentChatItem[] | undefined, page: AgentChatItem[]): AgentChatItem[] {
  return (current ?? []).reduce(upsertBySeq, page);
}

/** What a subagent came back with: the report it handed back, else its call's text result. */
export function subagentResult(item: Extract<AgentChatItem, { type: "tool_call" }>): string | null {
  if (item.subagent?.report) return item.subagent.report;
  const text = item.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n\n");
  return text === "" ? null : text;
}

/** The first line of a subagent's result, for its collapsed row. */
export function subagentPreview(result: string | null): string | null {
  const line = result
    ?.split("\n")
    .map((entry) => entry.replace(/^[\s#>*-]+/, "").trim())
    // A replayed Claude result can open with a harness tag (`<tools-used-before-summary>…`).
    .find((entry) => entry !== "" && !entry.startsWith("```") && !/^<([\w-]+)>.*<\/\1>$/.test(entry));
  return line ?? null;
}

/** Older items put in front of the loaded ones. A page from another epoch is stale: dropped. */
export function prependAgentChatHistory(
  state: AgentChatSnapshot | null,
  page: AgentChatHistoryResponse,
): AgentChatSnapshot | null {
  if (!state || page.epoch !== state.epoch) return state;
  const firstSeq = state.items[0]?.seq ?? Number.POSITIVE_INFINITY;
  const older = page.items.filter((item) => item.seq < firstSeq);
  return { ...state, items: [...older, ...state.items], hasMore: page.hasMore };
}

/** The seq to page back from, or null when nothing older is left to load. */
export function olderHistoryCursor(state: AgentChatSnapshot | null): number | null {
  if (!state?.hasMore) return null;
  return state.items[0]?.seq ?? null;
}

/** The slash commands matching what the composer holds, while it is still a bare `/name`. */
export function matchSlashCommands(commands: AgentChatCommand[], text: string): AgentChatCommand[] {
  const match = /^\/(\S*)$/.exec(text);
  if (!match) return [];
  const query = (match[1] ?? "").toLowerCase();
  return commands.filter((command) => command.name.toLowerCase().startsWith(query));
}

/** How the composer sends: null starts a turn (nothing runs). While a turn runs, steer when the agent can,
 *  else queue; `alternate` (mod+Enter) picks the other one when the agent can steer. */
export function composerSendMode(session: AgentChatSession | null, alternate: boolean): AgentChatSendMode | null {
  if (!session?.running) return null;
  if (!session.canSteer) return "queue";
  return alternate ? "queue" : "steer";
}

/** Allow options first, then refusals: the card's buttons, in order. */
export function splitPermissionOptions(options: AgentChatPermissionOption[]): {
  allow: AgentChatPermissionOption[];
  reject: AgentChatPermissionOption[];
} {
  return {
    allow: options.filter((option) => option.kind === "allow_once" || option.kind === "allow_always"),
    reject: options.filter((option) => option.kind === "reject_once" || option.kind === "reject_always"),
  };
}

function readFieldValue(
  field: AgentChatElicitationField,
  picked: string[],
  typed: string,
): AgentChatElicitationValue | null {
  switch (field.kind) {
    case "multi_select":
      return picked.length > 0 ? picked : null;
    case "boolean":
      return picked[0] === undefined ? null : picked[0] === "true";
    case "number":
    case "integer": {
      const value = Number(typed);
      const valid = typed !== "" && Number.isFinite(value) && (field.kind === "number" || Number.isInteger(value));
      return valid ? value : null;
    }
    case "string":
      return field.options.length > 0 ? (picked[0] ?? null) : typed !== "" ? typed : null;
  }
}

/** The answer to a question form: picked options (`choices`) and typed text (`texts`) by field
 *  key. null while a required field is unanswered. */
export function buildElicitationContent(
  fields: AgentChatElicitationField[],
  choices: Record<string, string[]>,
  texts: Record<string, string>,
): AgentChatElicitationContent | null {
  const content: AgentChatElicitationContent = {};
  for (const field of fields) {
    const value = readFieldValue(field, choices[field.key] ?? [], (texts[field.key] ?? "").trim());
    if (value === null) {
      if (field.required) return null;
      continue;
    }
    content[field.key] = value;
  }
  return content;
}

export type DiffLine = { kind: "context" | "added" | "removed"; text: string };

/** Above this many line pairs the diff is not aligned: old lines are shown removed, new ones added. */
const MAX_DIFF_CELLS = 250_000;

/** A line diff of a tool call's edit (LCS), for display only. */
export function diffLines(oldText: string | null, newText: string): DiffLine[] {
  const before = oldText === null || oldText === "" ? [] : oldText.split("\n");
  const after = newText === "" ? [] : newText.split("\n");
  if (before.length * after.length > MAX_DIFF_CELLS) {
    return [
      ...before.map((text): DiffLine => ({ kind: "removed", text })),
      ...after.map((text): DiffLine => ({ kind: "added", text })),
    ];
  }
  const rows = before.length + 1;
  const cols = after.length + 1;
  const lcs = new Uint32Array(rows * cols);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      lcs[i * cols + j] =
        before[i] === after[j]
          ? lcs[(i + 1) * cols + j + 1] + 1
          : Math.max(lcs[(i + 1) * cols + j], lcs[i * cols + j + 1]);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      lines.push({ kind: "context", text: before[i] });
      i++;
      j++;
    } else if (lcs[(i + 1) * cols + j] >= lcs[i * cols + j + 1]) {
      lines.push({ kind: "removed", text: before[i++] });
    } else {
      lines.push({ kind: "added", text: after[j++] });
    }
  }
  while (i < before.length) lines.push({ kind: "removed", text: before[i++] });
  while (j < after.length) lines.push({ kind: "added", text: after[j++] });
  return lines;
}

/** Raw tool input/output as readable text: strings as is, anything else as indented JSON. */
export function formatRawValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}
