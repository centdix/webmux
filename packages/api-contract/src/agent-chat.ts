import { z } from "zod";
import { AgentChatSendModeSchema } from "./agent-mode";
import { BuiltInAgentIdSchema } from "./schemas";

/**
 * Agent chat over ACP. One ACP session per worktree; every
 * `session/update` the adapter sends is converted once, server-side, into these items.
 * Items are ordered by `seq` inside one projection. A projection is rebuilt (new `epoch`,
 * seqs start over) each time the server reloads the session from the adapter.
 */

/** A built-in agent; those whose adapter has an ACP spec can chat. */
export const AgentChatAgentSchema = BuiltInAgentIdSchema;

/** ACP tool kinds, as the adapter reports them. `switch_mode` is a plan-mode exit. */
export const AgentChatToolKindSchema = z.enum([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

/** ACP tool statuses plus `interrupted`: the call was cut by a server restart or an adapter crash. */
export const AgentChatToolStatusSchema = z.enum(["pending", "in_progress", "completed", "failed", "interrupted"]);

export const AgentChatToolContentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  /** Always the latest diff the adapter sent for the call. `oldText` null = new file. */
  z.object({ type: z.literal("diff"), path: z.string(), oldText: z.string().nullable(), newText: z.string() }),
  /** Shell output streamed by the adapter (Codex). `exitCode`/`signal` stay null until it exits. */
  z.object({
    type: z.literal("terminal"),
    terminalId: z.string(),
    output: z.string(),
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
  }),
]);

export const AgentChatToolLocationSchema = z.object({
  path: z.string(),
  line: z.number().int().nullable(),
});

export const AgentChatAttachmentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("image"), mimeType: z.string() }),
  z.object({ type: z.literal("resource"), uri: z.string(), name: z.string() }),
]);

export const AgentChatPlanEntrySchema = z.object({
  content: z.string(),
  priority: z.enum(["high", "medium", "low"]),
  status: z.enum(["pending", "in_progress", "completed"]),
});

export const AgentChatPermissionOptionSchema = z.object({
  optionId: z.string(),
  name: z.string(),
  kind: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]),
});

export const AgentChatElicitationOptionSchema = z.object({
  value: z.string(),
  title: z.string(),
  description: z.string().nullable(),
});

/** One question field. `options` empty = free entry; `multi_select` answers with a string array. */
export const AgentChatElicitationFieldSchema = z.object({
  key: z.string(),
  kind: z.enum(["string", "number", "integer", "boolean", "multi_select"]),
  title: z.string().nullable(),
  description: z.string().nullable(),
  required: z.boolean(),
  options: z.array(AgentChatElicitationOptionSchema),
});

export const AgentChatElicitationValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
export const AgentChatElicitationContentSchema = z.record(AgentChatElicitationValueSchema);

/** A tool call that launched a subagent (Claude's Agent/Task). Its own steps are not transcript items:
 *  they arrive as `subagent_item` events and load with the subagent route. The call's `title` is the
 *  subagent's description and its `status` the subagent's. */
export const AgentChatSubagentSchema = z.object({
  /** The kind of subagent the agent asked for (Claude's `subagent_type`). */
  agentType: z.string().nullable(),
  /** The subagent's tool calls so far. */
  steps: z.number().int().nonnegative(),
  /** The title of the subagent's latest tool call while it runs; null when none runs. */
  currentStep: z.string().nullable(),
  /** The report the subagent handed back (Claude's SubagentHandback), when its call's result does not hold it. */
  report: z.string().nullable(),
  /** Launched to run in the background (Claude's `run_in_background`) and not handed back yet: it runs on
   *  after its launch call settled. */
  inBackground: z.boolean(),
});

const itemBase = {
  /** Stable within an epoch: `user:…`, `agent:…`, `tool:<toolCallId>`, a request id, … */
  id: z.string(),
  seq: z.number().int().nonnegative(),
  /** null for updates the agent sent outside any turn (e.g. a Claude background task finishing). */
  turnId: z.string().nullable(),
};

export const AgentChatItemSchema = z.discriminatedUnion("type", [
  z.object({
    ...itemBase,
    type: z.literal("user_message"),
    text: z.string(),
    attachments: z.array(AgentChatAttachmentSchema),
  }),
  z.object({ ...itemBase, type: z.literal("agent_message"), text: z.string() }),
  z.object({ ...itemBase, type: z.literal("thought"), text: z.string() }),
  /** A tool call. An unknown tool is still a `tool_call`: render `rawInput` / `rawOutput` generically. */
  z.object({
    ...itemBase,
    type: z.literal("tool_call"),
    toolCallId: z.string(),
    /** The agent's own tool name when it reports one (Claude: `Bash`, `Edit`, …). */
    name: z.string().nullable(),
    title: z.string(),
    kind: AgentChatToolKindSchema,
    status: AgentChatToolStatusSchema,
    content: z.array(AgentChatToolContentSchema),
    locations: z.array(AgentChatToolLocationSchema),
    rawInput: z.unknown(),
    rawOutput: z.unknown(),
    /** Set when the call launched a subagent. */
    subagent: AgentChatSubagentSchema.nullable(),
  }),
  /** The agent's current plan for the turn; replaced in place on every update. */
  z.object({
    ...itemBase,
    type: z.literal("plan"),
    entries: z.array(AgentChatPlanEntrySchema),
    markdown: z.string().nullable(),
  }),
  /** `session/request_permission`. `toolKind: "switch_mode"` is a plan approval, with the plan in `plan`. */
  z.object({
    ...itemBase,
    type: z.literal("permission_request"),
    toolCallId: z.string(),
    title: z.string(),
    toolKind: AgentChatToolKindSchema.nullable(),
    content: z.array(AgentChatToolContentSchema),
    rawInput: z.unknown(),
    plan: z.string().nullable(),
    options: z.array(AgentChatPermissionOptionSchema),
    status: z.enum(["pending", "selected", "cancelled"]),
    selectedOptionId: z.string().nullable(),
  }),
  /** `elicitation/create` in form mode: Claude's AskUserQuestion, Codex's request_user_input. */
  z.object({
    ...itemBase,
    type: z.literal("elicitation"),
    toolCallId: z.string().nullable(),
    message: z.string(),
    fields: z.array(AgentChatElicitationFieldSchema),
    status: z.enum(["pending", "accepted", "declined", "cancelled"]),
    answer: AgentChatElicitationContentSchema.nullable(),
  }),
  /** The turn was in flight when the server or the adapter went down. Offer "Continue" (a normal send). */
  z.object({ ...itemBase, type: z.literal("turn_interrupted") }),
  /** An adapter notice or a failed turn. */
  z.object({
    ...itemBase,
    type: z.literal("notice"),
    severity: z.enum(["info", "warning", "error"]),
    text: z.string(),
  }),
]);

export const AgentChatConfigSelectOptionSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  group: z.string().nullable(),
});

/** The models a built-in agent offers, as its adapter advertises them outside any worktree. */
export const AgentModelsResponseSchema = z.object({
  models: z.array(AgentChatConfigSelectOptionSchema),
});

/** A session setting the adapter advertises (`configOptions`): mode, model, effort,
 *  Codex `collaboration_mode`, … Only advertised options can be set. */
export const AgentChatConfigOptionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("select"),
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    category: z.string().nullable(),
    currentValue: z.string(),
    options: z.array(AgentChatConfigSelectOptionSchema),
  }),
  z.object({
    type: z.literal("boolean"),
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    category: z.string().nullable(),
    currentValue: z.boolean(),
  }),
]);

export const AgentChatCommandSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputHint: z.string().nullable(),
});

/** The context window and session cost the adapter last reported (`usage_update`). `costUsd` is null
 *  when the adapter reports no cost (Codex) or one in another currency. */
export const AgentChatUsageSchema = z.object({
  used: z.number().int().nonnegative(),
  size: z.number().int().positive(),
  costUsd: z.number().nonnegative().nullable(),
});

/** `stopped`: no adapter process (never started, or stopped when idle; it restarts on demand).
 *  `failed`: the adapter could not start; `error` says why. */
export const AgentChatAdapterStateSchema = z.enum(["stopped", "starting", "ready", "failed"]);

export const AgentChatStopReasonSchema = z.enum([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
  "error",
]);

/** A message waiting for the running turn to end, oldest first. */
export const AgentChatQueuedMessageSchema = z.object({
  id: z.string(),
  text: z.string(),
  /** Why the message, sent without the chat open (a worktree's first prompt), could not be sent: it stays
   *  here for the user to send again. */
  sendError: z.string().optional(),
});

export const AgentChatSessionSchema = z.object({
  agent: AgentChatAgentSchema,
  /** The ACP session id, which is also the TUI's (`claude --resume`, `codex resume`). */
  sessionId: z.string().nullable(),
  adapter: AgentChatAdapterStateSchema,
  error: z.string().nullable(),
  running: z.boolean(),
  activeTurnId: z.string().nullable(),
  /** When the running turn started, by the server clock. */
  activeTurnStartedAt: z.string().nullable(),
  /** How the last finished turn ended; null before any turn of this epoch ends. */
  lastStopReason: AgentChatStopReasonSchema.nullable(),
  /** A permission or a question is waiting for the user. */
  waiting: z.boolean(),
  /** The adapter takes a message into a running turn (`steer`); without it, a message sent while a turn
   *  runs is queued. */
  canSteer: z.boolean(),
  /** Messages to send as the next turns, oldest first, one turn each. */
  queued: z.array(AgentChatQueuedMessageSchema),
  /** The queue is held after a turn the user stopped or that failed: it drains again after the next
   *  message the user sends (or a queued one sent now). Server memory only: a server restart drops it. */
  queuePaused: z.boolean(),
  configOptions: z.array(AgentChatConfigOptionSchema),
  commands: z.array(AgentChatCommandSchema),
  /** Null until the adapter first reports usage. */
  usage: AgentChatUsageSchema.nullable(),
});

export const AgentChatSnapshotSchema = z.object({
  epoch: z.string(),
  session: AgentChatSessionSchema,
  /** The newest page of items, oldest first. */
  items: z.array(AgentChatItemSchema),
  /** Older items exist: fetch them with the history route (`before` = the first item's seq). */
  hasMore: z.boolean(),
  /** Every pending permission and question, even ones older than `items`. */
  pending: z.array(AgentChatItemSchema),
});

export const AgentChatHistoryQuerySchema = z.object({
  before: z.coerce.number().int().nonnegative(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const AgentChatHistoryResponseSchema = z.object({
  epoch: z.string(),
  items: z.array(AgentChatItemSchema),
  hasMore: z.boolean(),
});

/** `limit`: how many of the subagent's newest items to return. */
export const AgentChatSubagentQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export const AgentChatSubagentParamsSchema = z.object({
  id: z.string().min(1),
  toolCallId: z.string().min(1),
});

/** The longest chat message accepted, sent or queued. */
export const AGENT_CHAT_MESSAGE_MAX_LENGTH = 100_000;

/** `mode` only matters while a turn runs; it defaults to `steer` when the adapter can, else `queue`. */
export const AgentChatSendRequestSchema = z.object({
  text: z.string().trim().min(1).max(AGENT_CHAT_MESSAGE_MAX_LENGTH),
  mode: AgentChatSendModeSchema.optional(),
});

/** `started`: the message opened a new turn. `steered`: it joined the running turn. `queued`: it waits in
 *  `session.queued` as `queuedId`. */
export const AgentChatSendResponseSchema = z.discriminatedUnion("delivery", [
  z.object({ delivery: z.literal("started"), sessionId: z.string(), turnId: z.string() }),
  z.object({ delivery: z.literal("steered"), sessionId: z.string(), turnId: z.string() }),
  z.object({ delivery: z.literal("queued"), queuedId: z.string() }),
]);

export const AgentChatQueuedParamsSchema = z.object({
  id: z.string().min(1),
  queuedId: z.string().min(1),
});

export const AgentChatEditQueuedRequestSchema = z.object({
  text: z.string().trim().min(1).max(AGENT_CHAT_MESSAGE_MAX_LENGTH),
});

export const AgentChatCancelResponseSchema = z.object({
  /** false when no turn was running. */
  cancelled: z.boolean(),
});

export const AgentChatRequestParamsSchema = z.object({
  id: z.string().min(1),
  requestId: z.string().min(1),
});

export const AgentChatPermissionAnswerRequestSchema = z.object({
  optionId: z.string().min(1),
});

export const AgentChatElicitationAnswerRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("accept"), content: AgentChatElicitationContentSchema }),
  z.object({ action: z.literal("decline") }),
  z.object({ action: z.literal("cancel") }),
]);

export const AgentChatSetConfigRequestSchema = z.object({
  configId: z.string().min(1),
  value: z.union([z.string().min(1), z.boolean()]),
});

/** A past session of the worktree's agent in the worktree's directory, from the adapter's `session/list`. */
export const AgentChatPastSessionSchema = z.object({
  sessionId: z.string(),
  title: z.string().nullable(),
  /** ISO 8601; null when the adapter does not say. */
  updatedAt: z.string().nullable(),
  /** The session the chat has open now. */
  current: z.boolean(),
});

/** `supported` is false when the adapter cannot list sessions; `sessions` is then empty. Newest first. */
export const AgentChatSessionListResponseSchema = z.object({
  supported: z.boolean(),
  sessions: z.array(AgentChatPastSessionSchema),
});

export const AgentChatResumeRequestSchema = z.object({
  sessionId: z.string().min(1),
});

/** Server → browser on `/ws/agents/worktrees/:id/chat`. The first event is always a `snapshot`;
 *  a later `snapshot` (after the session was reloaded) replaces everything the client holds. */
export const AgentChatEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("snapshot"), snapshot: AgentChatSnapshotSchema }),
  /** A new item, or the new full state of an existing one (same `id`). */
  z.object({ type: z.literal("item"), item: AgentChatItemSchema }),
  /** Text appended to an `agent_message` or `thought` already sent. */
  z.object({ type: z.literal("text_delta"), itemId: z.string(), delta: z.string() }),
  z.object({ type: z.literal("session"), session: AgentChatSessionSchema }),
  /** A new item of the subagent launched by the tool call `parentToolCallId`, or its new full state (its
   *  messages and thoughts come whole, at most every few hundred ms, never as deltas). */
  z.object({ type: z.literal("subagent_item"), parentToolCallId: z.string(), item: AgentChatItemSchema }),
  /** The new summary of the subagent launched by the tool call `parentToolCallId`: set it on that call. */
  z.object({ type: z.literal("subagent_summary"), parentToolCallId: z.string(), subagent: AgentChatSubagentSchema }),
]);

export type AgentChatAgent = z.infer<typeof AgentChatAgentSchema>;
export type AgentChatToolKind = z.infer<typeof AgentChatToolKindSchema>;
export type AgentChatToolStatus = z.infer<typeof AgentChatToolStatusSchema>;
export type AgentChatToolContent = z.infer<typeof AgentChatToolContentSchema>;
export type AgentChatToolLocation = z.infer<typeof AgentChatToolLocationSchema>;
export type AgentChatAttachment = z.infer<typeof AgentChatAttachmentSchema>;
export type AgentChatPlanEntry = z.infer<typeof AgentChatPlanEntrySchema>;
export type AgentChatPermissionOption = z.infer<typeof AgentChatPermissionOptionSchema>;
export type AgentChatElicitationOption = z.infer<typeof AgentChatElicitationOptionSchema>;
export type AgentChatElicitationField = z.infer<typeof AgentChatElicitationFieldSchema>;
export type AgentChatElicitationValue = z.infer<typeof AgentChatElicitationValueSchema>;
export type AgentChatElicitationContent = z.infer<typeof AgentChatElicitationContentSchema>;
export type AgentChatSubagent = z.infer<typeof AgentChatSubagentSchema>;
export type AgentChatSubagentQuery = z.infer<typeof AgentChatSubagentQuerySchema>;
export type AgentChatItem = z.infer<typeof AgentChatItemSchema>;
export type AgentModelsResponse = z.infer<typeof AgentModelsResponseSchema>;
export type AgentChatConfigSelectOption = z.infer<typeof AgentChatConfigSelectOptionSchema>;
export type AgentChatConfigOption = z.infer<typeof AgentChatConfigOptionSchema>;
export type AgentChatCommand = z.infer<typeof AgentChatCommandSchema>;
export type AgentChatUsage = z.infer<typeof AgentChatUsageSchema>;
export type AgentChatAdapterState = z.infer<typeof AgentChatAdapterStateSchema>;
export type AgentChatStopReason = z.infer<typeof AgentChatStopReasonSchema>;
export type AgentChatQueuedMessage = z.infer<typeof AgentChatQueuedMessageSchema>;
export type AgentChatSendRequest = z.infer<typeof AgentChatSendRequestSchema>;
export type AgentChatEditQueuedRequest = z.infer<typeof AgentChatEditQueuedRequestSchema>;
export type AgentChatSession = z.infer<typeof AgentChatSessionSchema>;
export type AgentChatSnapshot = z.infer<typeof AgentChatSnapshotSchema>;
export type AgentChatHistoryQuery = z.infer<typeof AgentChatHistoryQuerySchema>;
export type AgentChatHistoryResponse = z.infer<typeof AgentChatHistoryResponseSchema>;
export type AgentChatSendResponse = z.infer<typeof AgentChatSendResponseSchema>;
export type AgentChatCancelResponse = z.infer<typeof AgentChatCancelResponseSchema>;
export type AgentChatPermissionAnswerRequest = z.infer<typeof AgentChatPermissionAnswerRequestSchema>;
export type AgentChatElicitationAnswerRequest = z.infer<typeof AgentChatElicitationAnswerRequestSchema>;
export type AgentChatSetConfigRequest = z.infer<typeof AgentChatSetConfigRequestSchema>;
export type AgentChatEvent = z.infer<typeof AgentChatEventSchema>;
export type AgentChatPastSession = z.infer<typeof AgentChatPastSessionSchema>;
export type AgentChatSessionListResponse = z.infer<typeof AgentChatSessionListResponseSchema>;
export type AgentChatResumeRequest = z.infer<typeof AgentChatResumeRequestSchema>;
