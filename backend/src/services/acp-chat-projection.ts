import { randomUUID } from "node:crypto";
import type {
  AvailableCommand,
  ContentBlock,
  RequestPermissionRequest,
  SessionConfigOption,
  SessionConfigSelectGroup,
  SessionConfigSelectOption,
  SessionUpdate,
  ToolCallContent,
  ToolCallUpdate,
  UsageUpdate,
} from "@agentclientprotocol/sdk";
import type {
  AgentChatAttachment,
  AgentChatCommand,
  AgentChatConfigOption,
  AgentChatConfigSelectOption,
  AgentChatElicitationAnswerRequest,
  AgentChatElicitationContent,
  AgentChatElicitationField,
  AgentChatElicitationValue,
  AgentChatItem,
  AgentChatPlanEntry,
  AgentChatSubagent,
  AgentChatToolContent,
  AgentChatUsage,
} from "@webmux/api-contract";
import { isRecord } from "../lib/type-guards";

/** What one input changed in the projection, in the order to send it. `session`: the
 *  session-level state (config options, commands) changed. */
export type AgentChatChange =
  | { type: "item"; item: AgentChatItem }
  | { type: "text_delta"; itemId: string; delta: string }
  | { type: "subagent_item"; parentToolCallId: string; item: AgentChatItem }
  | { type: "subagent_summary"; parentToolCallId: string; subagent: AgentChatSubagent }
  | { type: "session" };

type ItemOf<T extends AgentChatItem["type"]> = Extract<AgentChatItem, { type: T }>;
type ToolCallItem = ItemOf<"tool_call">;
type TextItemType = "agent_message" | "thought";
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ItemDraft = DistributiveOmit<AgentChatItem, "seq">;

/** A form elicitation as the projection needs it (the scope and mode are checked by the caller). */
export interface ElicitationFormInput {
  message: string;
  toolCallId: string | null;
  requestedSchema: unknown;
}

export interface AgentChatPage {
  items: AgentChatItem[];
  hasMore: boolean;
}

function isItemType<T extends AgentChatItem["type"]>(item: AgentChatItem, type: T): item is ItemOf<T> {
  return item.type === type;
}

function contentBlockText(block: ContentBlock): string {
  switch (block.type) {
    case "text":
      return block.text;
    case "resource_link":
      return block.uri;
    case "resource":
      return "text" in block.resource ? block.resource.text : block.resource.uri;
    default:
      return `[${block.type}]`;
  }
}

function contentBlockAttachment(block: ContentBlock): AgentChatAttachment | null {
  switch (block.type) {
    case "image":
      return { type: "image", mimeType: block.mimeType };
    case "resource_link":
      return { type: "resource", uri: block.uri, name: block.name };
    case "resource":
      return { type: "resource", uri: block.resource.uri, name: block.resource.uri };
    default:
      return null;
  }
}

function convertToolContent(
  content: ToolCallContent[],
  previous: readonly AgentChatToolContent[],
): AgentChatToolContent[] {
  const converted: AgentChatToolContent[] = [];
  for (const entry of content) {
    switch (entry.type) {
      case "content":
        converted.push({ type: "text", text: contentBlockText(entry.content) });
        break;
      case "diff":
        converted.push({ type: "diff", path: entry.path, oldText: entry.oldText ?? null, newText: entry.newText });
        break;
      case "terminal": {
        // A later update restating the terminal must not drop the output streamed so far.
        const known = previous.find((block) => block.type === "terminal" && block.terminalId === entry.terminalId);
        converted.push(
          known ?? { type: "terminal", terminalId: entry.terminalId, output: "", exitCode: null, signal: null },
        );
        break;
      }
      default:
        break;
    }
  }
  return converted;
}

function readString(raw: unknown): string | null {
  return typeof raw === "string" ? raw : null;
}

/** The agent's own tool name: ACP `name`, or Claude's `_meta.claudeCode.toolName`. */
function readToolName(update: Pick<ToolCallUpdate, "name" | "_meta">): string | null {
  if (update.name) return update.name;
  const claudeCode = update._meta?.claudeCode;
  return isRecord(claudeCode) ? readString(claudeCode.toolName) : null;
}

/** The Agent/Task call whose subagent made this update: Claude stamps `_meta.claudeCode.parentToolUseId` on
 *  every update of a subagent when the client does not take subagents as sessions of their own, webmux's pi
 *  adapter `_meta.webmux.parentToolCallId`. */
function readParentToolUseId(update: SessionUpdate): string | null {
  const meta = "_meta" in update ? update._meta : undefined;
  const claudeCode = meta?.claudeCode;
  const webmux = meta?.webmux;
  return (
    (isRecord(claudeCode) ? readString(claudeCode.parentToolUseId) : null) ??
    (isRecord(webmux) ? readString(webmux.parentToolCallId) : null)
  );
}

/** The severity of a message webmux's pi adapter marks `_meta.webmux.notice` (an extension's notification or custom
 *  message, pi's retries): a notice, not the assistant's words. Null for any other message. */
function readNoticeSeverity(update: Pick<SessionUpdate, "_meta">): ItemOf<"notice">["severity"] | null {
  const webmux = update._meta?.webmux;
  if (!isRecord(webmux) || !isRecord(webmux.notice)) return null;
  return noticeSeverity(readString(webmux.notice.severity) ?? "info");
}

/** Claude's tools that launch a subagent. */
const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);
/** The tool a Claude subagent hands its report back with: its result is the subagent's, not a step. */
const SUBAGENT_HANDBACK_TOOL = "SubagentHandback";

function emptySubagent(agentType: string | null): AgentChatSubagent {
  return { agentType, steps: 0, currentStep: null, report: null, inBackground: false };
}

/** A launch call's summary, with the subagent type its input names (Claude's `subagent_type`), running in the
 *  background from the update whose input asks for it until it hands back. */
function withLaunchInput(subagent: AgentChatSubagent | null, rawInput: unknown): AgentChatSubagent {
  const agentType = (isRecord(rawInput) ? readString(rawInput.subagent_type) : null) ?? subagent?.agentType ?? null;
  const base = subagent ?? emptySubagent(agentType);
  const launchedInBackground = isRecord(rawInput) && rawInput.run_in_background === true && base.report === null;
  return { ...base, agentType, inBackground: base.inBackground || launchedInBackground };
}

/** A pi subagent's launch call, which webmux's pi adapter marks `_meta.webmux.subagent`: running in the background
 *  from its launch, done once its end brings the report (what Claude's SubagentHandback does). Null for any other
 *  update. */
function withWebmuxSubagent(
  subagent: AgentChatSubagent | null,
  meta: ToolCallUpdate["_meta"],
): AgentChatSubagent | null {
  const webmux = meta?.webmux;
  if (!isRecord(webmux) || !isRecord(webmux.subagent)) return null;
  const { agentType, inBackground, report } = webmux.subagent;
  const base = subagent ?? emptySubagent(null);
  const ended = inBackground !== true;
  return {
    ...base,
    agentType: readString(agentType) ?? base.agentType,
    inBackground: !ended,
    report: readString(report) ?? base.report,
    currentStep: ended ? null : base.currentStep,
  };
}

function isRunning(status: ToolCallItem["status"]): boolean {
  return status === "pending" || status === "in_progress";
}

/** The diff an edit call's `rawInput` describes, for agents that send none: opencode's `write`
 *  (`filePath`, `content`) carries no ACP diff block, nor does its `edit` (`filePath`, `oldString`,
 *  `newString`) until it completes. */
function rawInputDiff(rawInput: unknown): AgentChatToolContent | null {
  if (!isRecord(rawInput)) return null;
  const path = readString(rawInput.filePath);
  if (!path) return null;
  const content = readString(rawInput.content);
  if (content !== null) return { type: "diff", path, oldText: null, newText: content };
  const oldText = readString(rawInput.oldString);
  const newText = readString(rawInput.newString);
  return oldText !== null && newText !== null ? { type: "diff", path, oldText, newText } : null;
}

function withRawInputDiff(
  content: AgentChatToolContent[],
  kind: ToolCallItem["kind"],
  rawInput: unknown,
): AgentChatToolContent[] {
  if (kind !== "edit" || content.some((block) => block.type === "diff")) return content;
  const diff = rawInputDiff(rawInput);
  return diff ? [diff, ...content] : content;
}

/** Codex streams shell output in `_meta.terminal_output_delta`, pi-acp in `_meta.terminal_output` (deltas too),
 *  and both the exit in `_meta.terminal_exit`. */
function applyTerminalMeta(content: AgentChatToolContent[], meta: ToolCallUpdate["_meta"]): AgentChatToolContent[] {
  if (!meta) return content;
  const delta = meta.terminal_output_delta ?? meta.terminal_output;
  const exit = meta.terminal_exit;
  let next = content;
  const withTerminal = (
    terminalId: string,
    edit: (block: AgentChatToolContent & { type: "terminal" }) => void,
  ): void => {
    next = next.map((block) => ({ ...block }));
    let block = next.find(
      (entry): entry is AgentChatToolContent & { type: "terminal" } =>
        entry.type === "terminal" && entry.terminalId === terminalId,
    );
    if (!block) {
      block = { type: "terminal", terminalId, output: "", exitCode: null, signal: null };
      next.push(block);
    }
    edit(block);
  };
  if (isRecord(delta)) {
    const terminalId = readString(delta.terminal_id);
    const data = readString(delta.data);
    if (terminalId && data !== null) {
      withTerminal(terminalId, (block) => {
        block.output += data;
      });
    }
  }
  if (isRecord(exit)) {
    const terminalId = readString(exit.terminal_id);
    if (terminalId) {
      withTerminal(terminalId, (block) => {
        block.exitCode = typeof exit.exit_code === "number" ? exit.exit_code : null;
        block.signal = readString(exit.signal);
      });
    }
  }
  return next;
}

/** Claude reports the cost only at the end of a turn, so an update without one keeps the last cost.
 *  opencode reports a cost of 0 for models it has no price for: no cost either. */
export function convertUsage(update: UsageUpdate, previous: AgentChatUsage | null): AgentChatUsage {
  const reported = update.cost?.currency === "USD" && update.cost.amount > 0 ? update.cost.amount : null;
  return { used: update.used, size: update.size, costUsd: reported ?? previous?.costUsd ?? null };
}

export function convertConfigOptions(options: readonly SessionConfigOption[]): AgentChatConfigOption[] {
  return options.map((option): AgentChatConfigOption => {
    const base = {
      id: option.id,
      name: option.name,
      description: option.description ?? null,
      category: option.category ?? null,
    };
    if (option.type === "boolean") return { ...base, type: "boolean", currentValue: option.currentValue };
    const entries: Array<SessionConfigSelectOption | SessionConfigSelectGroup> = option.options;
    const choices = entries.flatMap((entry): AgentChatConfigSelectOption[] =>
      "group" in entry
        ? entry.options.map((choice) => ({
            value: choice.value,
            name: choice.name,
            description: choice.description ?? null,
            group: entry.group,
          }))
        : [{ value: entry.value, name: entry.name, description: entry.description ?? null, group: null }],
    );
    return { ...base, type: "select", currentValue: option.currentValue, options: choices };
  });
}

function convertCommands(commands: readonly AvailableCommand[]): AgentChatCommand[] {
  return commands.map((command) => ({
    name: command.name,
    description: command.description,
    inputHint: command.input?.hint ?? null,
  }));
}

function readEnumOptions(raw: unknown): AgentChatElicitationField["options"] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (typeof entry === "string") return [{ value: entry, title: entry, description: null }];
    if (!isRecord(entry) || typeof entry.const !== "string") return [];
    return [
      {
        value: entry.const,
        title: readString(entry.title) ?? entry.const,
        description: readString(entry.description),
      },
    ];
  });
}

/** The form fields of an elicitation's `requestedSchema` (a restricted JSON Schema object). */
export function convertElicitationFields(requestedSchema: unknown): AgentChatElicitationField[] {
  if (!isRecord(requestedSchema) || !isRecord(requestedSchema.properties)) return [];
  const required = Array.isArray(requestedSchema.required) ? requestedSchema.required : [];
  return Object.entries(requestedSchema.properties).flatMap(([key, property]): AgentChatElicitationField[] => {
    if (!isRecord(property)) return [];
    const base = {
      key,
      title: readString(property.title),
      description: readString(property.description),
      required: required.includes(key),
    };
    switch (property.type) {
      case "number":
      case "integer":
      case "boolean":
        return [{ ...base, kind: property.type, options: [] }];
      case "array": {
        const items = isRecord(property.items) ? property.items : {};
        return [{ ...base, kind: "multi_select", options: readEnumOptions(items.anyOf ?? items.enum) }];
      }
      default:
        return [{ ...base, kind: "string", options: readEnumOptions(property.oneOf ?? property.enum) }];
    }
  });
}

function isValidElicitationValue(field: AgentChatElicitationField, value: AgentChatElicitationValue): boolean {
  const allowed = (choice: string): boolean =>
    field.options.length === 0 || field.options.some((option) => option.value === choice);
  switch (field.kind) {
    case "string":
      return typeof value === "string" && allowed(value);
    case "number":
      return typeof value === "number";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "multi_select":
      return Array.isArray(value) && value.every(allowed);
  }
}

/** Why an accepted answer does not fit the question's form, or null when it does. */
export function findInvalidElicitationAnswer(
  fields: readonly AgentChatElicitationField[],
  content: AgentChatElicitationContent,
): string | null {
  for (const [key, value] of Object.entries(content)) {
    const field = fields.find((entry) => entry.key === key);
    if (!field) return `Unknown field: ${key}`;
    if (!isValidElicitationValue(field, value)) return `Invalid value for ${key}`;
  }
  const missing = fields.find((field) => field.required && !(field.key in content));
  return missing ? `Missing required field: ${missing.key}` : null;
}

function noticeSeverity(raw: string): ItemOf<"notice">["severity"] {
  return raw === "warning" || raw === "error" ? raw : "info";
}

const PR_URL_PATTERN = /https:\/\/github\.com\/[^\s"'`]+\/pull\/\d+/;

function collectStrings(value: unknown, into: string[]): void {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) for (const entry of value) collectStrings(entry, into);
  else if (isRecord(value)) for (const entry of Object.values(value)) collectStrings(entry, into);
}

/** A completed `gh pr create` tool call → the PR it opened (`url` null when its output has none);
 *  null for any other call. Same rule as the hooks' `maybe_send_pr_opened`. */
export function findOpenedPr(item: AgentChatItem): { url: string | null } | null {
  if (item.type !== "tool_call" || item.status !== "completed" || item.kind !== "execute") return null;
  const command = isRecord(item.rawInput) ? readString(item.rawInput.command) : null;
  if (!(command ?? item.title).includes("gh pr create")) return null;
  const texts: string[] = [];
  for (const block of item.content) {
    if (block.type === "text") texts.push(block.text);
    if (block.type === "terminal") texts.push(block.output);
  }
  collectStrings(item.rawOutput, texts);
  for (const text of texts) {
    const match = PR_URL_PATTERN.exec(text);
    if (match) return { url: match[0] };
  }
  return { url: null };
}

/** The user message Claude writes into its transcript when a turn is cancelled, which a replay hands back
 *  as if the user had typed it; and the reply it makes up for it when the session resumes. */
const CLAUDE_INTERRUPT_MARKER = /^\[Request interrupted by user( for tool use)?\]$/;
const CLAUDE_INTERRUPT_REPLY = "No response requested.";

/** One list of items in seq order: the transcript, or the steps of one subagent. */
class ItemLog {
  readonly items: AgentChatItem[] = [];
  private readonly positions = new Map<string, number>();

  /** null for the transcript; for a subagent's steps, the tool call that launched it. */
  constructor(readonly parentToolCallId: string | null) {}

  get(id: string): AgentChatItem | null {
    const position = this.positions.get(id);
    return position === undefined ? null : (this.items[position] ?? null);
  }

  find<T extends AgentChatItem["type"]>(id: string, type: T): ItemOf<T> | null {
    const item = this.get(id);
    return item && isItemType(item, type) ? item : null;
  }

  push(draft: ItemDraft): AgentChatChange {
    const item: AgentChatItem = { ...draft, seq: this.items.length };
    this.positions.set(item.id, this.items.length);
    this.items.push(item);
    return this.itemChange(item);
  }

  replace(item: AgentChatItem): AgentChatChange {
    const position = this.positions.get(item.id);
    if (position !== undefined) this.items[position] = item;
    return this.itemChange(item);
  }

  /** Text appended to `item` (already replaced): a delta in the transcript, the whole item for a subagent. */
  textChange(item: AgentChatItem, delta: string): AgentChatChange {
    return this.parentToolCallId === null ? { type: "text_delta", itemId: item.id, delta } : this.itemChange(item);
  }

  /** Up to `limit` items before `before` (a seq), oldest first; the newest page when `before` is null. */
  page(before: number | null, limit: number): AgentChatPage {
    const end = Math.min(before ?? this.items.length, this.items.length);
    const start = Math.max(0, end - limit);
    return { items: this.items.slice(start, end), hasMore: start > 0 };
  }

  /** Its tool calls still running marked interrupted, and its background subagents stopped. */
  interruptRunning(): AgentChatChange[] {
    return this.items.flatMap((item) =>
      item.type === "tool_call" && (isRunning(item.status) || item.subagent?.inBackground)
        ? [
            this.replace({
              ...item,
              status: isRunning(item.status) ? "interrupted" : item.status,
              subagent: item.subagent && { ...item.subagent, currentStep: null, inBackground: false },
            }),
          ]
        : [],
    );
  }

  itemChange(item: AgentChatItem): AgentChatChange {
    return this.parentToolCallId === null
      ? { type: "item", item }
      : { type: "subagent_item", parentToolCallId: this.parentToolCallId, item };
  }
}

/**
 * The chat of one ACP session, rebuilt from scratch on every `session/load`: the single place
 * where `session/update`, permission requests and elicitations become contract items.
 */
export class AcpChatProjection {
  readonly epoch: string;
  configOptions: AgentChatConfigOption[] = [];
  commands: AgentChatCommand[] = [];
  usage: AgentChatUsage | null = null;
  private readonly log = new ItemLog(null);
  /** The steps of each subagent, by the id of the tool call that launched it. */
  private readonly subagentLogs = new Map<string, ItemLog>();
  /** The launching tool call of each subagent step's tool call; a nested subagent's steps go to the outermost one. */
  private readonly subagentOfStep = new Map<string, string>();
  /** The SubagentHandback calls seen, whose later updates may lose their tool name. */
  private readonly handbacks = new Set<string>();
  private turnId: string | null = null;
  private replaying = false;
  private replayTurns = 0;
  /** The last replayed update was Claude's interruption marker. */
  private afterInterruptMarker = false;

  constructor(epoch: string = randomUUID()) {
    this.epoch = epoch;
  }

  get currentTurnId(): string | null {
    return this.turnId;
  }

  /** Updates between `startReplay` and `endReplay` are a `session/load` replay: each user message opens a turn. */
  startReplay(): void {
    this.replaying = true;
  }

  /** Nothing runs once a fresh adapter has loaded the session: a tool call the replay left
   *  pending or in progress (Claude's cut call) was interrupted. */
  endReplay(): void {
    this.replaying = false;
    this.turnId = null;
    this.interruptRunning();
  }

  /** What still ran when the adapter stopped: its tool calls interrupted, its background subagents stopped. */
  interruptRunning(): AgentChatChange[] {
    return [this.log, ...this.subagentLogs.values()].flatMap((log) => log.interruptRunning());
  }

  /** A subagent still works in the background: it reports through the adapter, which must stay up. */
  get hasBackgroundSubagent(): boolean {
    return this.items.some((item) => item.type === "tool_call" && item.subagent?.inBackground === true);
  }

  beginTurn(turnId: string, text: string, attachments: AgentChatAttachment[] = []): AgentChatChange[] {
    this.turnId = turnId;
    return [this.push({ id: `user:${turnId}`, turnId, type: "user_message", text, attachments })];
  }

  /** A message the user steered into the running turn: a user message of that turn. */
  addSteer(turnId: string, text: string): AgentChatChange {
    return this.push({
      id: `user:steer:${this.items.length}`,
      turnId,
      type: "user_message",
      text,
      attachments: [],
    });
  }

  endTurn(): void {
    this.turnId = null;
  }

  setConfigOptions(options: readonly SessionConfigOption[]): AgentChatChange[] {
    this.configOptions = convertConfigOptions(options);
    return [{ type: "session" }];
  }

  applyUpdate(update: SessionUpdate): AgentChatChange[] {
    const afterInterruptMarker = this.afterInterruptMarker;
    this.afterInterruptMarker = false;
    if (
      afterInterruptMarker &&
      update.sessionUpdate === "agent_message_chunk" &&
      contentBlockText(update.content) === CLAUDE_INTERRUPT_REPLY
    ) {
      return [];
    }
    const parentToolCallId = readParentToolUseId(update) ?? this.knownStepParent(update);
    if (parentToolCallId !== null) return this.applySubagentUpdate(parentToolCallId, update);
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        return this.applyUserChunk(update.content, update.messageId ?? null);
      case "agent_message_chunk": {
        const severity = readNoticeSeverity(update);
        if (severity !== null) return [this.addNotice(severity, contentBlockText(update.content))];
        return this.applyTextChunk(this.log, "agent_message", update.content, update.messageId ?? null);
      }
      case "agent_thought_chunk":
        return this.applyTextChunk(this.log, "thought", update.content, update.messageId ?? null);
      case "tool_call":
      case "tool_call_update":
        return this.applyTranscriptToolCall(update);
      case "plan":
        return this.upsertPlan(update.entries, null);
      case "plan_update":
        return update.plan.type === "items"
          ? this.upsertPlan(update.plan.entries, null)
          : this.upsertPlan([], update.plan.content);
      case "available_commands_update":
        this.commands = convertCommands(update.availableCommands);
        return [{ type: "session" }];
      case "config_option_update":
        return this.setConfigOptions(update.configOptions);
      case "usage_update":
        this.usage = convertUsage(update, this.usage);
        return [{ type: "session" }];
      case "notice":
        return [
          this.addNotice(
            noticeSeverity(update.severity),
            [update.title, update.description].filter(Boolean).join("\n"),
          ),
        ];
      default:
        return [];
    }
  }

  addNotice(severity: ItemOf<"notice">["severity"], text: string): AgentChatChange {
    return this.push({ id: `notice:${this.items.length}`, turnId: this.turnId, type: "notice", severity, text });
  }

  addPermission(requestId: string, request: RequestPermissionRequest): AgentChatChange[] {
    const { toolCall } = request;
    const plan =
      toolCall.kind === "switch_mode" && isRecord(toolCall.rawInput) ? readString(toolCall.rawInput.plan) : null;
    return [
      this.push({
        id: requestId,
        turnId: this.turnId,
        type: "permission_request",
        toolCallId: toolCall.toolCallId,
        title: toolCall.title ?? "Permission requested",
        toolKind: toolCall.kind ?? null,
        content: convertToolContent(toolCall.content ?? [], []),
        rawInput: toolCall.rawInput,
        plan,
        options: request.options.map((option) => ({ optionId: option.optionId, name: option.name, kind: option.kind })),
        status: "pending",
        selectedOptionId: null,
      }),
    ];
  }

  settlePermission(requestId: string, optionId: string | null): AgentChatChange[] {
    const item = this.find(requestId, "permission_request");
    if (!item) return [];
    return [
      this.replace({ ...item, status: optionId === null ? "cancelled" : "selected", selectedOptionId: optionId }),
    ];
  }

  addElicitation(requestId: string, request: ElicitationFormInput): AgentChatChange[] {
    return [
      this.push({
        id: requestId,
        turnId: this.turnId,
        type: "elicitation",
        toolCallId: request.toolCallId,
        message: request.message,
        fields: convertElicitationFields(request.requestedSchema),
        status: "pending",
        answer: null,
      }),
    ];
  }

  settleElicitation(requestId: string, response: AgentChatElicitationAnswerRequest): AgentChatChange[] {
    const item = this.find(requestId, "elicitation");
    if (!item) return [];
    if (response.action === "accept") {
      return [this.replace({ ...item, status: "accepted", answer: response.content })];
    }
    return [this.replace({ ...item, status: response.action === "decline" ? "declined" : "cancelled" })];
  }

  /** The last turn was cut (D4): webmux's own record says so, the replay cannot (Codex drops the cut call). */
  markInterrupted(): AgentChatChange {
    const lastTurnId = this.items.findLast((item) => item.turnId !== null)?.turnId ?? null;
    return this.push({ id: `interrupted:${this.items.length}`, turnId: lastTurnId, type: "turn_interrupted" });
  }

  pendingRequests(): AgentChatItem[] {
    return this.items.filter(
      (item) => (item.type === "permission_request" || item.type === "elicitation") && item.status === "pending",
    );
  }

  /** Up to `limit` items before `before` (a seq), oldest first; the newest page when `before` is null. */
  page(before: number | null, limit: number): AgentChatPage {
    return this.log.page(before, limit);
  }

  /** The newest `limit` steps of the subagent the tool call `toolCallId` launched, oldest first. */
  subagentPage(toolCallId: string, limit: number): AgentChatPage {
    return this.subagentLogs.get(toolCallId)?.page(null, limit) ?? { items: [], hasMore: false };
  }

  get(id: string): AgentChatItem | null {
    return this.log.get(id);
  }

  private get items(): readonly AgentChatItem[] {
    return this.log.items;
  }

  private find<T extends AgentChatItem["type"]>(id: string, type: T): ItemOf<T> | null {
    return this.log.find(id, type);
  }

  private push(draft: ItemDraft): AgentChatChange {
    return this.log.push(draft);
  }

  private replace(item: AgentChatItem): AgentChatChange {
    return this.log.replace(item);
  }

  /** A later update of a subagent's tool call that lost its `parentToolUseId`. */
  private knownStepParent(update: SessionUpdate): string | null {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return null;
    return this.subagentOfStep.get(update.toolCallId) ?? null;
  }

  /** An update a subagent made: its messages and tool calls become steps of the call that launched it, never
   *  transcript items. Its prompt echo and its plan are left out. */
  private applySubagentUpdate(directParentId: string, update: SessionUpdate): AgentChatChange[] {
    const parentToolCallId = this.subagentOfStep.get(directParentId) ?? directParentId;
    let log = this.subagentLogs.get(parentToolCallId);
    if (!log) {
      log = new ItemLog(parentToolCallId);
      this.subagentLogs.set(parentToolCallId, log);
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
        return this.applyTextChunk(
          log,
          update.sessionUpdate === "agent_message_chunk" ? "agent_message" : "thought",
          update.content,
          update.messageId ?? null,
        );
      case "tool_call":
      case "tool_call_update": {
        const handback = readToolName(update) === SUBAGENT_HANDBACK_TOOL || this.handbacks.has(update.toolCallId);
        if (handback && directParentId === parentToolCallId) {
          this.handbacks.add(update.toolCallId);
          this.subagentOfStep.set(update.toolCallId, parentToolCallId);
          const message = isRecord(update.rawInput) ? readString(update.rawInput.message) : null;
          return message === null
            ? []
            : this.updateSubagent(parentToolCallId, { report: message, currentStep: null, inBackground: false });
        }
        this.subagentOfStep.set(update.toolCallId, parentToolCallId);
        const step = this.applyToolCall(log, update);
        return [step, ...this.updateSubagent(parentToolCallId, this.summarizeSteps(log))];
      }
      default:
        return [];
    }
  }

  private summarizeSteps(log: ItemLog): Pick<AgentChatSubagent, "steps" | "currentStep"> {
    const calls = log.items.filter((item) => isItemType(item, "tool_call"));
    const running = calls.findLast((item) => isRunning(item.status));
    return { steps: calls.length, currentStep: running?.title ?? null };
  }

  /** The launching call's subagent summary changed, sent as a `subagent_summary`; nothing when it already
   *  holds it. A launch the projection never saw (its updates came before a reload) starts a generic one. */
  private updateSubagent(toolCallId: string, changes: Partial<AgentChatSubagent>): AgentChatChange[] {
    const id = `tool:${toolCallId}`;
    const started = !this.find(id, "tool_call");
    if (started) this.applyToolCall(this.log, { toolCallId });
    const call = this.find(id, "tool_call");
    if (!call) return [];
    const current = call.subagent ?? emptySubagent(null);
    const next = { ...current, ...changes };
    const same =
      next.agentType === current.agentType &&
      next.steps === current.steps &&
      next.currentStep === current.currentStep &&
      next.report === current.report &&
      next.inBackground === current.inBackground;
    if (same && call.subagent) return [];
    const updated = { ...call, subagent: next };
    this.replace(updated);
    return [
      started
        ? this.log.itemChange(updated)
        : { type: "subagent_summary", parentToolCallId: toolCallId, subagent: next },
    ];
  }

  /** A tool call of the main agent. A launch that settles interrupts the steps its subagent left running. */
  private applyTranscriptToolCall(update: ToolCallUpdate): AgentChatChange[] {
    const change = this.applyToolCall(this.log, update);
    const call = this.find(`tool:${update.toolCallId}`, "tool_call");
    if (!call?.subagent || isRunning(call.status) || call.subagent.inBackground) return [change];
    const interrupted = this.subagentLogs.get(update.toolCallId)?.interruptRunning() ?? [];
    if (call.subagent.currentStep === null) return [change, ...interrupted];
    return [this.replace({ ...call, subagent: { ...call.subagent, currentStep: null } }), ...interrupted];
  }

  private applyUserChunk(content: ContentBlock, messageId: string | null): AgentChatChange[] {
    // A live prompt is added by `beginTurn`; adapters do not echo it, but never show it twice.
    if (!this.replaying && this.turnId !== null) return [];
    const existing = messageId ? this.find(`user:${messageId}`, "user_message") : null;
    const last = this.items.at(-1);
    const target = existing ?? (messageId === null && last?.type === "user_message" ? last : null);
    const attachment = contentBlockAttachment(content);
    const text = content.type === "text" ? content.text : "";
    if (this.replaying && !target && CLAUDE_INTERRUPT_MARKER.test(text)) {
      this.afterInterruptMarker = true;
      return [this.addNotice("info", "Interrupted")];
    }
    if (target) {
      return [
        this.replace({
          ...target,
          text: target.text + text,
          attachments: attachment ? [...target.attachments, attachment] : target.attachments,
        }),
      ];
    }
    if (this.replaying) {
      this.replayTurns += 1;
      this.turnId = `replay:${this.replayTurns}`;
    }
    return [
      this.push({
        id: `user:${messageId ?? this.items.length}`,
        turnId: this.turnId,
        type: "user_message",
        text,
        attachments: attachment ? [attachment] : [],
      }),
    ];
  }

  /** Chunks are grouped by `messageId`; without one, they extend the last item when it is the same kind. */
  private applyTextChunk(
    log: ItemLog,
    type: TextItemType,
    content: ContentBlock,
    messageId: string | null,
  ): AgentChatChange[] {
    const text = contentBlockText(content);
    const last = log.items.at(-1);
    const target = messageId
      ? log.find(`${type}:${messageId}`, type)
      : last && isItemType(last, type) && last.turnId === this.turnId
        ? last
        : null;
    if (target) {
      const updated = { ...target, text: target.text + text };
      log.replace(updated);
      return [log.textChange(updated, text)];
    }
    return [log.push({ id: `${type}:${messageId ?? log.items.length}`, turnId: this.turnId, type, text })];
  }

  private applyToolCall(
    log: ItemLog,
    update: Pick<ToolCallUpdate, "toolCallId"> & Partial<ToolCallUpdate>,
  ): AgentChatChange {
    const id = `tool:${update.toolCallId}`;
    const existing = log.find(id, "tool_call");
    // A tool call is unknown until its first update: an update for an unseen one starts a generic block.
    const base: Omit<ToolCallItem, "seq"> = existing ?? {
      id,
      turnId: this.turnId,
      type: "tool_call",
      toolCallId: update.toolCallId,
      name: null,
      title: "Tool call",
      kind: "other",
      status: "pending",
      content: [],
      locations: [],
      rawInput: undefined,
      rawOutput: undefined,
      subagent: null,
    };
    const name = readToolName(update) ?? base.name;
    const content = update.content ? convertToolContent(update.content, base.content) : base.content;
    const kind = update.kind ?? base.kind;
    const rawInput = update.rawInput === undefined ? base.rawInput : update.rawInput;
    const next: Omit<ToolCallItem, "seq"> = {
      ...base,
      name,
      title: update.title ?? base.title,
      kind,
      status: update.status ?? base.status,
      content: withRawInputDiff(applyTerminalMeta(content, update._meta), kind, rawInput),
      locations: update.locations
        ? update.locations.map((location) => ({ path: location.path, line: location.line ?? null }))
        : base.locations,
      rawInput,
      rawOutput: update.rawOutput === undefined ? base.rawOutput : update.rawOutput,
      subagent:
        withWebmuxSubagent(base.subagent, update._meta) ??
        (name !== null && SUBAGENT_TOOLS.has(name) ? withLaunchInput(base.subagent, rawInput) : base.subagent),
    };
    return existing ? log.replace({ ...next, seq: existing.seq }) : log.push(next);
  }

  private upsertPlan(entries: AgentChatPlanEntry[], markdown: string | null): AgentChatChange[] {
    const id = `plan:${this.turnId ?? this.items.length}`;
    const existing = this.find(id, "plan");
    if (existing) return [this.replace({ ...existing, entries, markdown })];
    return [this.push({ id, turnId: this.turnId, type: "plan", entries, markdown })];
  }
}
