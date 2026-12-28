import { randomUUID } from "node:crypto";
import {
  type AgentCapabilities,
  type ClientCapabilities,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  PROTOCOL_VERSION,
  type InitializeResponse,
  type ListSessionsResponse,
  type NewSessionRequest,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionInfo,
  type SessionNotification,
  type SystemPrompt,
} from "@agentclientprotocol/sdk";
import type {
  AgentChatAdapterState,
  AgentChatAgent,
  AgentChatCancelResponse,
  AgentChatConfigOption,
  AgentChatElicitationAnswerRequest,
  AgentChatEvent,
  AgentChatHistoryResponse,
  AgentChatPastSession,
  AgentChatSendMode,
  AgentChatSendResponse,
  AgentChatSession,
  AgentChatSessionListResponse,
  AgentChatSnapshot,
  AgentChatStopReason,
} from "@webmux/api-contract";
import { type AcpAdapterConnection, type AcpAdapterLauncher, createAcpClientApp } from "../adapters/acp-process";
import type { AgentAcpSpec } from "../agents/types";
import type { RuntimeEvent } from "../domain/events";
import type { AcpConfigChoice } from "../domain/model";
import { createKeyedSerializer } from "../lib/async";
import { log } from "../lib/log";
import {
  AcpChatProjection,
  type AgentChatChange,
  type DistributiveOmit,
  findInvalidElicitationAnswer,
  printedPrUrls,
} from "./acp-chat-projection";
import {
  ACP_STEER_METHOD,
  AcpMessageQueue,
  MAX_QUEUED_MESSAGES,
  holdsQueue,
  isSteerInjected,
  readSteeringSupport,
  resolveSendMode,
} from "./acp-message-queue";
import { err, ok, type WorktreeConversationResult } from "./worktree-conversation-result";

/** Everything the service needs to run a worktree's chat session. */
export interface AcpWorktreeTarget {
  worktreeId: string;
  agent: AgentChatAgent;
  agentBinary: string;
  spec: AgentAcpSpec;
  cwd: string;
  gitDir: string;
  /** The webmux env (`WEBMUX_WORKTREE_ID`, `WEBMUX_BRANCH`, dotenv, …): the adapter's process env. */
  env: Record<string, string>;
  /** Appended to the agent's system prompt when a session is created (or given at launch, see
   *  `AgentAcpSpec.systemPrompt`); the agent persists it. */
  systemPrompt: string;
  yolo: boolean;
  /** The session to load (saved for the worktree, else the newest on disk); null starts a new one. */
  sessionId: string | null;
}

/** "A turn is in flight", persisted by webmux itself: the replay cannot tell, Codex drops the cut call. */
export interface AcpTurnMarker {
  sessionId: string;
  turnId: string;
  startedAt: string;
}

export interface AcpTurnMarkerStore {
  read(gitDir: string): Promise<AcpTurnMarker | null>;
  write(gitDir: string, marker: AcpTurnMarker): Promise<void>;
  clear(gitDir: string): Promise<void>;
}

/** Config options the user set in the chat (not adapter defaults), in the order they were made, which is the
 *  order they are restored in. */
export interface AcpConfigChoiceStore<Key extends string = string> {
  read(key: Key): Promise<AcpConfigChoice[]>;
  write(key: Key, choices: AcpConfigChoice[]): Promise<void>;
}

export interface AcpSessionServiceDependencies {
  launch: AcpAdapterLauncher;
  resolveTarget(worktreeId: string): Promise<WorktreeConversationResult<AcpWorktreeTarget>>;
  saveSessionId(target: AcpWorktreeTarget, sessionId: string): Promise<void>;
  turnMarkers: AcpTurnMarkerStore;
  /** A worktree's choices, by git dir: restored after every start, because a fresh adapter starts the loaded
   *  session from its own defaults. */
  configChoices: AcpConfigChoiceStore;
  /** The model and effort last chosen for an agent, in any worktree: what a new worktree's chat starts on. */
  agentConfigChoices: AcpConfigChoiceStore<AgentChatAgent>;
  /** Status, waiting and PR-opened of a worktree in an ACP session come from here, not from hooks. */
  emitRuntimeEvent(event: RuntimeEvent): void;
  idleTimeoutMs?: number;
}

export type AgentChatListener = (event: AgentChatEvent) => void;

/** Which session a start opens: the known one (loaded, else a new one), a new one, or `sessionId` strictly
 *  (a failed load fails the start). */
export type AcpOpenIntent = { kind: "known" } | { kind: "new" } | { kind: "load"; sessionId: string };

type PendingRequest =
  | { kind: "permission"; optionIds: string[]; settle(optionId: string | null): void }
  | { kind: "elicitation"; settle(answer: AgentChatElicitationAnswerRequest): void };

interface AcpWorktreeSession {
  target: AcpWorktreeTarget;
  projection: AcpChatProjection;
  adapter: AcpAdapterConnection | null;
  /** Bumped whenever an adapter is replaced, so callbacks from an older one are ignored. */
  generation: number;
  /** The kills of replaced adapters: nothing may load the session before their processes are gone. */
  stopping: Promise<void>;
  state: AgentChatAdapterState;
  error: string | null;
  sessionId: string | null;
  configChoices: AcpConfigChoice[];
  starting: Promise<void> | null;
  /** The projection of the session being created or loaded: updates build it without being streamed, while
   *  `projection` still shows the chat as it was. */
  opening: AcpChatProjection | null;
  /** The adapter was stopped idle: `projection` holds the whole session, so the next start can resume it
   *  without a replay. */
  stoppedIdle: boolean;
  turnId: string | null;
  /** When the last turn started: the running one's start while `turnId` is set. */
  turnStartedAt: string | null;
  lastStopReason: AgentChatStopReason | null;
  /** The adapter advertised the steering extension at `initialize`. */
  canSteer: boolean;
  /** The adapter advertised `session/list` at `initialize`. */
  canList: boolean;
  queue: AcpMessageQueue;
  pending: Map<string, PendingRequest>;
  /** How many background tasks the adapter last said it runs. */
  backgroundTasks: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** When each running tool call was first seen, by `changeKey`. */
  toolCallStarts: Map<string, number>;
  /** Tool calls whose printed PR URLs were reported, by `changeKey`. */
  reportedPrToolCalls: Set<string>;
  /** The latest state of the subagent messages and thoughts being written, not sent yet, by `changeKey`. */
  heldSubagentText: Map<string, SubagentItemChange>;
  subagentTextTimer: ReturnType<typeof setTimeout> | null;
}

type SubagentItemChange = Extract<AgentChatChange, { type: "subagent_item" }>;

/** An item across the worktree's agents: item ids are only unique within one agent's session. */
function changeKey(change: SubagentItemChange | Extract<AgentChatChange, { type: "item" }>): string {
  return `${change.type === "subagent_item" ? change.subagentId : ""}\n${change.item.id}`;
}

/** A subagent's message or thought being written is sent whole, at most this often. */
export const SUBAGENT_TEXT_THROTTLE_MS = 250;

export const AGENT_CHAT_PAGE_SIZE = 50;
/** How many of a subagent's newest steps the subagent route returns by default. */
export const AGENT_CHAT_SUBAGENT_PAGE_SIZE = 200;
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
/** How many past sessions `listSessions` collects at most, over every page. */
export const MAX_LISTED_SESSIONS = 100;

const CLIENT_CAPABILITIES: ClientCapabilities = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  // Without it Claude disables AskUserQuestion.
  elicitation: { form: {} },
  // Subagents come as sessions of their own; without it Codex shows nothing of what one does.
  subagents: {},
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** ACP's "Authentication required" error code. */
const AUTH_REQUIRED_CODE = -32000;

/** Why a session could not start. The adapters use the agent's existing login, so an agent that is
 *  not logged in gets pointed at its own CLI, where the login happens. */
function startErrorMessage(error: unknown, agentBinary: string): string {
  const message = errorMessage(error);
  return error instanceof RequestError && error.code === AUTH_REQUIRED_CODE
    ? `${message} Log in by running \`${agentBinary}\` in a terminal, then reopen the chat.`
    : message;
}

function canListSessions(initialized: InitializeResponse): boolean {
  return initialized.agentCapabilities?.sessionCapabilities?.list != null;
}

function offersValue(option: AgentChatConfigOption, value: string | boolean): boolean {
  return option.type === "boolean" ? typeof value === "boolean" : option.options.some((entry) => entry.value === value);
}

/** The option categories a new worktree takes over from the last choice. Not the permission mode: full access
 *  granted to one worktree must not reach the next. */
const AGENT_WIDE_CATEGORIES: ReadonlySet<string | null> = new Set(["model", "thought_level"]);

function agentWideChoices(choices: AcpConfigChoice[], options: AgentChatConfigOption[]): AcpConfigChoice[] {
  const ids = new Set(options.filter((option) => AGENT_WIDE_CATEGORIES.has(option.category)).map(({ id }) => id));
  return choices.filter((choice) => ids.has(choice.configId));
}

/** The session a start loads, or null when it creates one. */
function sessionToLoad(session: AcpWorktreeSession, intent: AcpOpenIntent): string | null {
  if (intent.kind === "new") return null;
  return intent.kind === "load" ? intent.sessionId : (session.sessionId ?? session.target.sessionId);
}

/** The chosen options the adapter moved on its own (a plan approved, a mode a model cannot run) take
 *  the value it moved them to, so a restore does not bring back a stale one. */
function followConfigChoices(choices: AcpConfigChoice[], options: AgentChatConfigOption[]): AcpConfigChoice[] {
  return choices.map((choice) => {
    const option = options.find((entry) => entry.id === choice.configId);
    return option && option.currentValue !== choice.value ? { ...choice, value: option.currentValue } : choice;
  });
}

/** The listed sessions of the worktree's directory, newest first (undated last), the open one flagged. */
export function toPastSessions(
  infos: SessionInfo[],
  cwd: string,
  currentSessionId: string | null,
): AgentChatPastSession[] {
  return infos
    .filter((info) => info.cwd === cwd)
    .map((info) => ({
      sessionId: info.sessionId,
      title: info.title ?? null,
      updatedAt: info.updatedAt ?? null,
      current: info.sessionId === currentSessionId,
    }))
    .sort((a, b) => (b.updatedAt ? Date.parse(b.updatedAt) : 0) - (a.updatedAt ? Date.parse(a.updatedAt) : 0));
}

function toElicitationResponse(answer: AgentChatElicitationAnswerRequest): CreateElicitationResponse {
  return answer.action === "accept" ? { action: "accept", content: answer.content } : { action: answer.action };
}

async function setConfigOption(
  adapter: AcpAdapterConnection,
  sessionId: string,
  configId: string,
  value: string | boolean,
): Promise<SessionConfigOption[]> {
  const response = await adapter.agent.request(
    "session/set_config_option",
    typeof value === "boolean" ? { sessionId, configId, type: "boolean", value } : { sessionId, configId, value },
  );
  return response.configOptions;
}

/**
 * One ACP session per worktree whose chat runs over ACP: adapter started on demand and stopped
 * when idle, a projection rebuilt by `session/load` (or kept, when the session resumes after an idle stop),
 * permissions and questions held server-side, and the worktree's status derived from the ACP stream.
 */
export class AcpSessionService {
  private readonly sessions = new Map<string, AcpWorktreeSession>();
  private readonly listeners = new Map<string, Set<AgentChatListener>>();
  private readonly idleTimeoutMs: number;
  private shuttingDown = false;
  /** Marker writes and clears of one worktree, in order: a turn's clear must not land after the next
   *  turn's write. */
  private readonly serializeMarker = createKeyedSerializer();
  private readonly serializeConfigChoices = createKeyedSerializer();
  /** Messages that failed before their worktree had a session, for its next one to take. */
  private readonly unsent = new Map<string, { text: string; error: string }[]>();

  constructor(private readonly deps: AcpSessionServiceDependencies) {
    this.idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  }

  /** Start the session if needed and return the chat as it stands. */
  async attach(worktreeId: string): Promise<WorktreeConversationResult<AgentChatSnapshot>> {
    const session = await this.resolveSession(worktreeId);
    if (!session.ok) return session;
    await this.ensureStarted(session.data);
    return ok(this.buildSnapshot(session.data));
  }

  /** The chat as it stands, without starting anything; null before the first attach. */
  snapshot(worktreeId: string): AgentChatSnapshot | null {
    const session = this.sessions.get(worktreeId);
    return session ? this.buildSnapshot(session) : null;
  }

  history(
    worktreeId: string,
    before: number,
    limit: number = AGENT_CHAT_PAGE_SIZE,
  ): WorktreeConversationResult<AgentChatHistoryResponse> {
    const session = this.sessions.get(worktreeId);
    if (!session) return err(409, "The chat is not attached: attach it first");
    return ok({ epoch: session.projection.epoch, ...session.projection.page(before, limit) });
  }

  /** The newest items of a subagent. */
  subagent(
    worktreeId: string,
    subagentId: string,
    limit: number = AGENT_CHAT_SUBAGENT_PAGE_SIZE,
  ): WorktreeConversationResult<AgentChatHistoryResponse> {
    const session = this.sessions.get(worktreeId);
    if (!session) return err(409, "The chat is not attached: attach it first");
    return ok({ epoch: session.projection.epoch, ...session.projection.subagentPage(subagentId, limit) });
  }

  subscribe(worktreeId: string, listener: AgentChatListener): () => void {
    const listeners = this.listeners.get(worktreeId) ?? new Set<AgentChatListener>();
    listeners.add(listener);
    this.listeners.set(worktreeId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(worktreeId);
    };
  }

  /** Start a turn with `text`, or while one runs, steer it in or queue it (`mode`, see `resolveSendMode`).
   *  A message sent while nothing runs also releases a held queue, which drains after its turn. */
  async send(
    worktreeId: string,
    text: string,
    mode?: AgentChatSendMode,
  ): Promise<WorktreeConversationResult<AgentChatSendResponse>> {
    const resolved = await this.resolveReadySession(worktreeId);
    if (!resolved.ok) return resolved;
    const { session, adapter, sessionId } = resolved.data;
    if (session.turnId === null) {
      session.queue.resume();
      return ok(await this.startTurn(session, adapter, sessionId, text));
    }
    const resolvedMode = resolveSendMode(mode, session.canSteer);
    if (!resolvedMode.ok) return err(409, resolvedMode.error);
    if (resolvedMode.mode === "queue") {
      if (session.queue.full) return err(409, `The queue is full (${MAX_QUEUED_MESSAGES} messages)`);
      return ok(this.enqueue(session, text, false));
    }
    return await this.steer(session, adapter, sessionId, session.turnId, text);
  }

  /** Send a message no one is there to retry (the prompt a worktree is created or opened with): one that
   *  cannot be sent waits in the chat's queue, with the reason, until the user sends it again. */
  async sendOrKeep(worktreeId: string, text: string): Promise<WorktreeConversationResult<AgentChatSendResponse>> {
    const sent = await this.send(worktreeId, text).catch(
      (error: unknown): WorktreeConversationResult<AgentChatSendResponse> => err(500, errorMessage(error)),
    );
    if (sent.ok) return sent;
    const session = this.sessions.get(worktreeId);
    if (session) {
      this.keepUnsent(session, text, sent.error);
      this.publishSession(session);
    } else {
      this.unsent.set(worktreeId, [...(this.unsent.get(worktreeId) ?? []), { text, error: sent.error }]);
    }
    return sent;
  }

  private keepUnsent(session: AcpWorktreeSession, text: string, error: string): void {
    session.queue.addUnsent(text, error);
    if (session.turnId === null) session.queue.hold();
  }

  /** Change the text of a queued message. */
  editQueued(worktreeId: string, queuedId: string, text: string): WorktreeConversationResult<null> {
    const session = this.sessions.get(worktreeId);
    if (!session?.queue.edit(queuedId, text)) return err(404, `No queued message: ${queuedId}`);
    this.publishSession(session);
    return ok(null);
  }

  /** Drop a queued message. */
  cancelQueued(worktreeId: string, queuedId: string): WorktreeConversationResult<null> {
    const session = this.sessions.get(worktreeId);
    if (!session?.queue.remove(queuedId)) return err(404, `No queued message: ${queuedId}`);
    this.publishSession(session);
    return ok(null);
  }

  /** Send a queued message now: steered into the running turn, or as a new turn (which releases a held queue). */
  async sendQueuedNow(
    worktreeId: string,
    queuedId: string,
  ): Promise<WorktreeConversationResult<AgentChatSendResponse>> {
    const session = this.sessions.get(worktreeId);
    const index = session?.queue.list.findIndex((entry) => entry.id === queuedId) ?? -1;
    const message = session?.queue.list[index];
    if (!session || !message) return err(404, `No queued message: ${queuedId}`);
    if (session.turnId !== null && !session.canSteer) {
      return err(409, "This agent cannot take a message mid-turn: it is sent when the turn ends");
    }
    // Out of the queue first: a turn ending meanwhile must not drain it as well.
    session.queue.remove(queuedId);
    const sent = await this.send(worktreeId, message.text, "steer");
    if (!sent.ok) {
      session.queue.restore(message.sendError === undefined ? message : { ...message, sendError: sent.error }, index);
    }
    this.publishSession(session);
    return sent;
  }

  private async resolveReadySession(
    worktreeId: string,
  ): Promise<
    WorktreeConversationResult<{ session: AcpWorktreeSession; adapter: AcpAdapterConnection; sessionId: string }>
  > {
    const resolved = await this.resolveSession(worktreeId);
    if (!resolved.ok) return resolved;
    const session = resolved.data;
    await this.ensureStarted(session);
    const { adapter, sessionId } = session;
    if (session.state !== "ready" || !adapter || !sessionId) {
      return err(503, session.error ?? "The agent session is not running");
    }
    return ok({ session, adapter, sessionId });
  }

  /** Open a turn: the user message, the running status and the turn marker, then `session/prompt`. Everything
   *  before the marker write runs synchronously, so the turn is in flight once this is called. */
  private async startTurn(
    session: AcpWorktreeSession,
    adapter: AcpAdapterConnection,
    sessionId: string,
    text: string,
  ): Promise<AgentChatSendResponse> {
    const turnId = randomUUID();
    const startedAt = new Date().toISOString();
    session.turnId = turnId;
    session.turnStartedAt = startedAt;
    this.clearIdleTimer(session);
    this.publish(session, session.projection.beginTurn(turnId, text));
    this.publishSession(session);
    this.emit(session, { type: "agent_status_changed", lifecycle: "running" });
    const marker = { sessionId, turnId, startedAt };
    await this.serializeMarker(session.target.gitDir, () => this.deps.turnMarkers.write(session.target.gitDir, marker));

    adapter.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }).then(
      (response) => this.finishTurn(session, turnId, response.stopReason, null, adapter),
      (error: unknown) => this.finishTurn(session, turnId, "error", errorMessage(error), adapter),
    );
    return { delivery: "started", sessionId, turnId };
  }

  private enqueue(session: AcpWorktreeSession, text: string, front: boolean): AgentChatSendResponse {
    const queued = session.queue.add(text, front);
    this.publishSession(session);
    return { delivery: "queued", queuedId: queued.id };
  }

  /** Send `text` into the running turn. When the adapter answers that no turn could take it (the turn ended
   *  meanwhile), it is queued first instead, and drains like any queued message. */
  private async steer(
    session: AcpWorktreeSession,
    adapter: AcpAdapterConnection,
    sessionId: string,
    turnId: string,
    text: string,
  ): Promise<WorktreeConversationResult<AgentChatSendResponse>> {
    let response: unknown;
    try {
      response = await adapter.agent.request(ACP_STEER_METHOD, {
        sessionId,
        prompt: [{ type: "text", text }],
        _meta: { steering: { idleBehavior: "promptRequired" } },
      });
    } catch (error) {
      return err(502, `The agent did not take the message: ${errorMessage(error)}`);
    }
    if (isSteerInjected(response)) {
      this.publish(session, [session.projection.addSteer(turnId, text)]);
      return ok({ delivery: "steered", sessionId, turnId });
    }
    const queued = this.enqueue(session, text, true);
    if (session.turnId === null && session.adapter === adapter) this.drainQueue(session, adapter, sessionId);
    return ok(queued);
  }

  /** Start the next queued message as a turn, unless the queue is held or empty. */
  private drainQueue(session: AcpWorktreeSession, adapter: AcpAdapterConnection, sessionId: string): void {
    const next = session.queue.next();
    if (!next) return;
    this.startTurn(session, adapter, sessionId, next.text).catch((error: unknown) => {
      log.error(`[acp] worktreeId=${session.target.worktreeId} queued turn failed to start: ${errorMessage(error)}`);
      const { turnId } = session;
      if (turnId !== null) void this.finishTurn(session, turnId, "error", errorMessage(error), adapter);
    });
  }

  async cancel(worktreeId: string): Promise<WorktreeConversationResult<AgentChatCancelResponse>> {
    const session = this.sessions.get(worktreeId);
    if (!session?.adapter || !session.sessionId || session.turnId === null) return ok({ cancelled: false });
    // Held before the adapter hears it: a turn ending on its own meanwhile must not drain the queue either.
    session.queue.hold();
    this.publishSession(session);
    await session.adapter.agent.notify("session/cancel", { sessionId: session.sessionId });
    // The spec has the client answer every pending request `cancelled` once it cancels.
    this.cancelPending(session);
    return ok({ cancelled: true });
  }

  answerPermission(worktreeId: string, requestId: string, optionId: string): WorktreeConversationResult<null> {
    const pending = this.sessions.get(worktreeId)?.pending.get(requestId);
    if (pending?.kind !== "permission") return err(404, `No pending permission request: ${requestId}`);
    if (!pending.optionIds.includes(optionId)) return err(400, `Unknown option for this request: ${optionId}`);
    pending.settle(optionId);
    return ok(null);
  }

  answerElicitation(
    worktreeId: string,
    requestId: string,
    answer: AgentChatElicitationAnswerRequest,
  ): WorktreeConversationResult<null> {
    const session = this.sessions.get(worktreeId);
    const pending = session?.pending.get(requestId);
    const question = session?.projection.get(requestId);
    if (pending?.kind !== "elicitation" || question?.type !== "elicitation") {
      return err(404, `No pending question: ${requestId}`);
    }
    const invalid = answer.action === "accept" ? findInvalidElicitationAnswer(question.fields, answer.content) : null;
    if (invalid) return err(400, invalid);
    pending.settle(answer);
    return ok(null);
  }

  /** Set an option the adapter advertises (mode, model, Codex collaboration_mode, …). */
  async setConfigOption(
    worktreeId: string,
    configId: string,
    value: string | boolean,
  ): Promise<WorktreeConversationResult<AgentChatSession>> {
    const resolved = await this.resolveSession(worktreeId);
    if (!resolved.ok) return resolved;
    const session = resolved.data;
    await this.ensureStarted(session);
    const { adapter, sessionId } = session;
    if (session.state !== "ready" || !adapter || !sessionId) {
      return err(503, session.error ?? "The agent session is not running");
    }
    const option = session.projection.configOptions.find((entry) => entry.id === configId);
    if (!option) return err(404, `The agent does not advertise the setting: ${configId}`);
    if (!offersValue(option, value)) return err(400, `Invalid value for ${configId}: ${String(value)}`);
    this.publish(
      session,
      session.projection.setConfigOptions(await setConfigOption(adapter, sessionId, configId, value)),
    );
    session.configChoices = followConfigChoices(
      [...session.configChoices.filter((choice) => choice.configId !== configId), { configId, value }],
      session.projection.configOptions,
    );
    await this.saveConfigChoices(session);
    if (AGENT_WIDE_CATEGORIES.has(option.category)) await this.saveAgentConfigChoices(session);
    return ok(this.buildSessionState(session));
  }

  /** Open a new session in place of the current one, which stays on disk (`/new`). */
  async newSession(worktreeId: string): Promise<WorktreeConversationResult<AgentChatSnapshot>> {
    return await this.reopen(worktreeId, { kind: "new" });
  }

  /** Load the past session `sessionId` in place of the current one (`/resume`). A session that does not
   *  load is an error, and the chat goes back to the session it had. */
  async resumeSession(worktreeId: string, sessionId: string): Promise<WorktreeConversationResult<AgentChatSnapshot>> {
    return await this.reopen(worktreeId, { kind: "load", sessionId });
  }

  /** The agent's past sessions in the worktree's directory (`session/list`), newest first. */
  async listSessions(worktreeId: string): Promise<WorktreeConversationResult<AgentChatSessionListResponse>> {
    const resolved = await this.resolveReadySession(worktreeId);
    if (!resolved.ok) return resolved;
    const { session, adapter } = resolved.data;
    if (!session.canList) return ok({ supported: false, sessions: [] });
    const { cwd } = session.target;
    const infos: SessionInfo[] = [];
    let cursor: string | null = null;
    try {
      do {
        const page: ListSessionsResponse = await adapter.agent.request("session/list", { cwd, cursor });
        infos.push(...page.sessions);
        cursor = page.nextCursor ?? null;
      } while (cursor !== null && infos.length < MAX_LISTED_SESSIONS);
    } catch (error) {
      return err(502, `The agent did not list its sessions: ${errorMessage(error)}`);
    }
    return ok({
      supported: true,
      sessions: toPastSessions(infos, cwd, session.sessionId).slice(0, MAX_LISTED_SESSIONS),
    });
  }

  /** Whether the worktree's session has a turn in flight, and waits for an approval or an answer; null
   *  when the worktree has no session. */
  activity(worktreeId: string): { running: boolean; waiting: boolean } | null {
    const session = this.sessions.get(worktreeId);
    return session ? { running: session.turnId !== null, waiting: session.pending.size > 0 } : null;
  }

  activeTurns(): Array<{ worktreeId: string; waiting: boolean }> {
    return [...this.sessions.values()]
      .filter((session) => session.turnId !== null)
      .map((session) => ({ worktreeId: session.target.worktreeId, waiting: session.pending.size > 0 }));
  }

  /** Stop the worktree's session for good (mode switch, close, remove): cancel the turn in flight, kill the
   *  adapter's process group and wait for it to exit, then forget the session. The turn was stopped on
   *  purpose, so it is not shown as interrupted on the next load. */
  async stop(worktreeId: string): Promise<void> {
    this.unsent.delete(worktreeId);
    const session = this.sessions.get(worktreeId);
    if (!session) return;
    // A start in progress would otherwise attach a new adapter to the forgotten session.
    if (session.starting) await session.starting;
    this.sessions.delete(worktreeId);
    const { adapter, sessionId } = session;
    if (adapter && sessionId && session.turnId !== null) {
      await adapter.agent.notify("session/cancel", { sessionId }).catch(() => {});
    }
    const turnId = session.turnId;
    session.turnId = null;
    await this.stopAdapter(session, "stopped", null);
    await this.clearTurnMarker(session, turnId);
  }

  /** Server shutdown: cancel the turns in flight, kill every adapter. Turn markers are kept,
   *  so after the restart the chat shows the turn as interrupted. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await Promise.allSettled(
      [...this.sessions.values()].map(async (session) => {
        if (session.adapter && session.sessionId && session.turnId !== null) {
          await session.adapter.agent.notify("session/cancel", { sessionId: session.sessionId }).catch(() => {});
        }
        await this.stopAdapter(session, "stopped", null);
      }),
    );
  }

  private async resolveSession(worktreeId: string): Promise<WorktreeConversationResult<AcpWorktreeSession>> {
    const existing = this.sessions.get(worktreeId);
    if (existing) return ok(existing);
    const target = await this.deps.resolveTarget(worktreeId);
    if (!target.ok) return target;
    const created = this.sessions.get(worktreeId) ?? {
      target: target.data,
      projection: new AcpChatProjection(),
      adapter: null,
      generation: 0,
      stopping: Promise.resolve(),
      state: "stopped",
      error: null,
      sessionId: target.data.sessionId,
      configChoices: [],
      starting: null,
      opening: null,
      stoppedIdle: false,
      turnId: null,
      turnStartedAt: null,
      lastStopReason: null,
      canSteer: false,
      canList: false,
      queue: new AcpMessageQueue(),
      pending: new Map(),
      backgroundTasks: 0,
      idleTimer: null,
      toolCallStarts: new Map(),
      reportedPrToolCalls: new Set(),
      heldSubagentText: new Map(),
      subagentTextTimer: null,
    };
    this.sessions.set(worktreeId, created);
    for (const { text, error } of this.unsent.get(worktreeId) ?? []) this.keepUnsent(created, text, error);
    this.unsent.delete(worktreeId);
    return ok(created);
  }

  private async ensureStarted(session: AcpWorktreeSession): Promise<void> {
    if (session.state === "ready" && session.adapter) return;
    session.starting ??= this.start(session, { kind: "known" })
      .then(() => {})
      .finally(() => {
        session.starting = null;
      });
    await session.starting;
  }

  /** Replace the open session with a new one or a past one, as one start: a start in flight goes first,
   *  and anything arriving meanwhile waits for this one. */
  private async reopen(
    worktreeId: string,
    intent: Exclude<AcpOpenIntent, { kind: "known" }>,
  ): Promise<WorktreeConversationResult<AgentChatSnapshot>> {
    const resolved = await this.resolveSession(worktreeId);
    if (!resolved.ok) return resolved;
    const session = resolved.data;
    while (session.starting) await session.starting;
    if (intent.kind === "load" && intent.sessionId === session.sessionId) return await this.attach(worktreeId);
    let failure: string | null = null;
    session.starting = this.restart(session, intent)
      .then((error) => {
        failure = error;
      })
      .finally(() => {
        session.starting = null;
      });
    await session.starting;
    return failure === null ? ok(this.buildSnapshot(session)) : err(502, failure);
  }

  /** End the open session's turn (its queue dropped, its marker cleared) and start `intent`; the error
   *  when it did not start. A past session that does not load gives way to the previous one again. */
  private async restart(
    session: AcpWorktreeSession,
    intent: Exclude<AcpOpenIntent, { kind: "known" }>,
  ): Promise<string | null> {
    const { adapter, sessionId, turnId } = session;
    // Not ready from here on: a message sent meanwhile waits for the new session.
    session.state = "starting";
    session.turnId = null;
    session.lastStopReason = null;
    session.queue = new AcpMessageQueue();
    if (adapter && sessionId && turnId !== null) {
      await adapter.agent.notify("session/cancel", { sessionId }).catch(() => {});
      this.emit(session, { type: "agent_stopped" });
    }
    await this.clearTurnMarker(session, null);
    if (await this.start(session, intent)) return null;
    const error = session.error ?? "The agent session is not running";
    if (intent.kind !== "load") return error;
    await this.start(session, { kind: "known" });
    return `Could not resume session ${intent.sessionId}: ${error}`;
  }

  /** Start an adapter and open the session `intent` names; whether the session is ready. */
  private async start(session: AcpWorktreeSession, intent: AcpOpenIntent): Promise<boolean> {
    const { worktreeId } = session.target;
    // A session `stop` forgot (a mode switch, a close) must not get an adapter next to the TUI.
    if (this.shuttingDown || this.sessions.get(worktreeId) !== session) return false;
    // The previous adapter's process group must be gone before anything loads the session.
    await this.stopAdapter(session, "starting", null);
    this.publishSession(session);
    const refreshed = await this.deps.resolveTarget(worktreeId);
    if (!refreshed.ok) {
      // The worktree left chat mode: forget the session, so a later chat starts from its current target.
      if (this.sessions.get(worktreeId) === session) this.sessions.delete(worktreeId);
      this.fail(session, refreshed.error);
      return false;
    }
    session.target = refreshed.data;
    const { target } = session;
    const generation = session.generation;
    const loads = sessionToLoad(session, intent) !== null;
    await this.readConfigChoices(session, loads);

    const app = createAcpClientApp({
      onSessionUpdate: (notification) => this.handleUpdate(session, generation, notification),
      onBackgroundTasks: (running) => this.handleBackgroundTasks(session, generation, running),
      onPermissionRequest: (request, signal) => this.handlePermissionRequest(session, generation, request, signal),
      onElicitation: (request, signal) => this.handleElicitation(session, generation, request, signal),
    });
    const launched = await this.deps.launch(
      {
        worktreeId: target.worktreeId,
        agentBinary: target.agentBinary,
        spec: target.spec,
        cwd: target.cwd,
        gitDir: target.gitDir,
        env: target.env,
        systemPrompt: target.systemPrompt,
        yolo: target.yolo,
        configChoices: loads ? session.configChoices : [],
      },
      app,
    );
    if (!launched.ok) {
      this.fail(session, launched.error);
      return false;
    }
    const adapter = launched.data;
    session.adapter = adapter;
    void adapter.closed.then(() => this.handleAdapterClosed(session, adapter));

    let resumed: boolean;
    let notices: AgentChatChange[];
    try {
      const initialized = await adapter.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: CLIENT_CAPABILITIES,
        clientInfo: { name: "webmux", version: "0.0.0" },
      });
      if (initialized.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(`The adapter speaks ACP v${initialized.protocolVersion}, webmux needs v${PROTOCOL_VERSION}`);
      }
      session.canSteer = readSteeringSupport(initialized._meta);
      session.canList = canListSessions(initialized);
      const opened = await this.openSession(session, adapter, initialized.agentCapabilities, intent);
      const { sessionId, configOptions } = opened;
      resumed = opened.resumed;
      session.sessionId = sessionId;
      session.projection.setConfigOptions(configOptions);
      await this.deps.saveSessionId(target, sessionId);
      // A resumed chat already shows the turn a marker is about.
      const marker = resumed ? null : await this.deps.turnMarkers.read(target.gitDir);
      if (marker?.sessionId === sessionId) session.projection.markInterrupted();
      // Precedence: the user's choice, then the profile's yolo, then the adapter's default.
      if (target.yolo) await this.applyYoloMode(session, adapter, sessionId);
      notices = await this.restoreConfigChoices(session, adapter, sessionId);
      session.state = "ready";
      session.error = null;
      session.stoppedIdle = false;
    } catch (error) {
      log.warn(`[acp] worktreeId=${target.worktreeId} session start failed: ${errorMessage(error)}`);
      if (session.adapter === adapter) {
        session.adapter = null;
        session.generation += 1;
      }
      await adapter.stop();
      this.fail(session, startErrorMessage(error, target.agentBinary));
      return false;
    }
    // The clients of a resumed chat keep it as they have it: a snapshot would drop the older pages they loaded.
    if (resumed) {
      this.publish(session, notices);
      this.publishSession(session);
    } else {
      this.publishSnapshot(session);
    }
    this.scheduleIdle(session);
    return true;
  }

  /** `session/resume` the known session when its chat is held whole, else `session/load` the session `intent`
   *  names into a fresh projection, or `session/new`: for the known session when there is none (or it no
   *  longer loads); a session asked for by id must load. */
  private async openSession(
    session: AcpWorktreeSession,
    adapter: AcpAdapterConnection,
    capabilities: AgentCapabilities | undefined,
    intent: AcpOpenIntent,
  ): Promise<{ sessionId: string; configOptions: SessionConfigOption[]; resumed: boolean }> {
    const { target } = session;
    const canLoad = capabilities?.loadSession === true;
    // Every way to open a session takes it: a stored session gets it again, as a resumed TUI does.
    // An agent that takes it at launch gets it from its launch env on every start instead.
    const systemPrompt: SystemPrompt | undefined =
      target.systemPrompt && target.spec.systemPrompt === "session"
        ? { mode: "append", content: [{ type: "text", text: target.systemPrompt }] }
        : undefined;
    const setup: NewSessionRequest = { cwd: target.cwd, mcpServers: [], systemPrompt, _meta: target.spec.sessionMeta };
    if (intent.kind === "load" && !canLoad) throw new Error("The agent cannot load past sessions");
    const knownSessionId = sessionToLoad(session, intent);
    if (
      knownSessionId &&
      intent.kind === "known" &&
      session.stoppedIdle &&
      capabilities?.sessionCapabilities?.resume != null
    ) {
      try {
        const response = await adapter.agent.request("session/resume", { sessionId: knownSessionId, ...setup });
        return { sessionId: knownSessionId, configOptions: response.configOptions ?? [], resumed: true };
      } catch (error) {
        log.warn(
          `[acp] worktreeId=${target.worktreeId} session/resume ${knownSessionId} failed: ${errorMessage(error)}`,
        );
      }
    }
    if (knownSessionId && canLoad) {
      const replay = new AcpChatProjection();
      replay.startReplay();
      session.opening = replay;
      try {
        const loaded = await adapter.agent.request("session/load", { sessionId: knownSessionId, ...setup });
        replay.endReplay();
        session.projection = replay;
        return { sessionId: knownSessionId, configOptions: loaded.configOptions ?? [], resumed: false };
      } catch (error) {
        log.warn(`[acp] worktreeId=${target.worktreeId} session/load ${knownSessionId} failed: ${errorMessage(error)}`);
        if (intent.kind === "load") throw error;
      } finally {
        session.opening = null;
      }
    }
    const fresh = new AcpChatProjection();
    session.opening = fresh;
    try {
      const created = await adapter.agent.request("session/new", setup);
      session.projection = fresh;
      return { sessionId: created.sessionId, configOptions: created.configOptions ?? [], resumed: false };
    } finally {
      session.opening = null;
    }
  }

  /** A yolo profile starts each session in the adapter's bypass mode, when it is advertised. */
  private async applyYoloMode(
    session: AcpWorktreeSession,
    adapter: AcpAdapterConnection,
    sessionId: string,
  ): Promise<void> {
    const yoloMode = session.target.spec.yoloMode;
    if (yoloMode === null) return;
    const mode = session.projection.configOptions.find(
      (option) => option.type === "select" && option.options.some((entry) => entry.value === yoloMode),
    );
    if (!mode || mode.currentValue === yoloMode) return;
    if (session.configChoices.some((choice) => choice.configId === mode.id)) return;
    session.projection.setConfigOptions(await setConfigOption(adapter, sessionId, mode.id, yoloMode));
  }

  /** Re-apply the user's choices, in the order they were made, before the first prompt. A choice the adapter
   *  no longer offers is dropped, one it refuses is kept for the next start; either is reported in the
   *  returned notice. */
  private async restoreConfigChoices(
    session: AcpWorktreeSession,
    adapter: AcpAdapterConnection,
    sessionId: string,
  ): Promise<AgentChatChange[]> {
    const kept: AcpConfigChoice[] = [];
    const unrestored: string[] = [];
    for (const choice of session.configChoices) {
      const option = session.projection.configOptions.find((entry) => entry.id === choice.configId);
      const label = `${option?.name ?? choice.configId} = ${String(choice.value)}`;
      if (!option || !offersValue(option, choice.value)) {
        unrestored.push(`${label} (no longer offered)`);
        continue;
      }
      kept.push(choice);
      if (option.currentValue === choice.value) continue;
      try {
        session.projection.setConfigOptions(await setConfigOption(adapter, sessionId, choice.configId, choice.value));
      } catch (error) {
        log.warn(`[acp] worktreeId=${session.target.worktreeId} restoring ${label} failed: ${errorMessage(error)}`);
        unrestored.push(`${label} (${errorMessage(error)})`);
      }
    }
    if (kept.length !== session.configChoices.length) {
      session.configChoices = kept;
      await this.saveConfigChoices(session);
    }
    if (unrestored.length === 0) return [];
    return [session.projection.addNotice("warning", `Some chat settings were not restored: ${unrestored.join("; ")}`)];
  }

  /** Read the worktree's choices. Without any, a session about to be created starts from the last ones made for
   *  its agent, saved as the worktree's own so that a later choice elsewhere does not change them. */
  private async readConfigChoices(session: AcpWorktreeSession, loads: boolean): Promise<void> {
    const { gitDir, agent } = session.target;
    session.configChoices = await this.deps.configChoices.read(gitDir);
    if (loads || session.configChoices.length > 0) return;
    session.configChoices = await this.deps.agentConfigChoices.read(agent);
    if (session.configChoices.length > 0) await this.saveConfigChoices(session);
  }

  private async saveAgentConfigChoices(session: AcpWorktreeSession): Promise<void> {
    const { agent } = session.target;
    const choices = agentWideChoices(session.configChoices, session.projection.configOptions);
    await this.deps.agentConfigChoices.write(agent, choices).catch((error: unknown) => {
      log.warn(`[acp] agent=${agent} saving the last chat settings failed: ${errorMessage(error)}`);
    });
  }

  private async saveConfigChoices(session: AcpWorktreeSession): Promise<void> {
    const { gitDir, worktreeId } = session.target;
    const choices = session.configChoices;
    await this.serializeConfigChoices(gitDir, () => this.deps.configChoices.write(gitDir, choices)).catch(
      (error: unknown) => {
        log.warn(`[acp] worktreeId=${worktreeId} saving chat settings failed: ${errorMessage(error)}`);
      },
    );
  }

  private handleUpdate(session: AcpWorktreeSession, generation: number, notification: SessionNotification): void {
    if (generation !== session.generation) return;
    if (session.opening) {
      session.opening.applyUpdate(notification.sessionId, notification.update);
      return;
    }
    const changes = session.projection.applyUpdate(notification.sessionId, notification.update);
    if (notification.update.sessionUpdate === "config_option_update" && session.state === "ready") {
      const followed = followConfigChoices(session.configChoices, session.projection.configOptions);
      if (followed.some((choice, index) => choice !== session.configChoices[index])) {
        session.configChoices = followed;
        void this.saveConfigChoices(session);
      }
    }
    this.publish(session, changes);
    this.reportPrintedPrUrls(session, changes);
    // Updates also arrive outside any turn (Claude background tasks); they count as activity.
    if (session.turnId === null) this.scheduleIdle(session);
  }

  private handleBackgroundTasks(session: AcpWorktreeSession, generation: number, running: number): void {
    if (generation !== session.generation) return;
    session.backgroundTasks = running;
    if (session.turnId === null) this.scheduleIdle(session);
  }

  private handlePermissionRequest(
    session: AcpWorktreeSession,
    generation: number,
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    if (generation !== session.generation) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const settle = (optionId: string | null): void => {
        if (!session.pending.delete(requestId)) return;
        resolve({ outcome: optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId } });
        this.publish(session, session.projection.settlePermission(requestId, optionId));
        this.afterRequestSettled(session);
      };
      session.pending.set(requestId, {
        kind: "permission",
        optionIds: request.options.map((option) => option.optionId),
        settle,
      });
      signal.addEventListener("abort", () => settle(null), { once: true });
      this.publish(session, session.projection.addPermission(requestId, request));
      this.afterRequestOpened(session);
    });
  }

  private handleElicitation(
    session: AcpWorktreeSession,
    generation: number,
    request: CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    // Only form questions are declared (`elicitation.form`); anything else is declined.
    if (generation !== session.generation || !("requestedSchema" in request)) {
      return Promise.resolve({ action: "decline" });
    }
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const settle = (answer: AgentChatElicitationAnswerRequest): void => {
        if (!session.pending.delete(requestId)) return;
        resolve(toElicitationResponse(answer));
        this.publish(session, session.projection.settleElicitation(requestId, answer));
        this.afterRequestSettled(session);
      };
      session.pending.set(requestId, { kind: "elicitation", settle });
      signal.addEventListener("abort", () => settle({ action: "cancel" }), { once: true });
      this.publish(
        session,
        session.projection.addElicitation(requestId, {
          message: request.message,
          toolCallId: "toolCallId" in request && typeof request.toolCallId === "string" ? request.toolCallId : null,
          requestedSchema: request.requestedSchema,
        }),
      );
      this.afterRequestOpened(session);
    });
  }

  private afterRequestOpened(session: AcpWorktreeSession): void {
    this.clearIdleTimer(session);
    this.publishSession(session);
    // Requests opened while another one is pending are the same wait.
    if (session.pending.size === 1) this.emit(session, { type: "agent_status_changed", lifecycle: "idle" });
  }

  private afterRequestSettled(session: AcpWorktreeSession): void {
    this.publishSession(session);
    if (session.pending.size > 0) return;
    if (session.turnId !== null) this.emit(session, { type: "agent_status_changed", lifecycle: "running" });
    else this.scheduleIdle(session);
  }

  private cancelPending(session: AcpWorktreeSession): void {
    for (const pending of [...session.pending.values()]) {
      if (pending.kind === "permission") pending.settle(null);
      else pending.settle({ action: "cancel" });
    }
  }

  private async finishTurn(
    session: AcpWorktreeSession,
    turnId: string,
    stopReason: AgentChatStopReason,
    failure: string | null,
    adapter: AcpAdapterConnection,
  ): Promise<void> {
    if (session.turnId !== turnId) return;
    session.turnId = null;
    session.lastStopReason = stopReason;
    this.flushSubagentText(session);
    this.publish(session, session.projection.endTurn());
    this.cancelPending(session);
    // A turn cut by the adapter dying (or by a shutdown) keeps its marker: the next load shows it interrupted.
    const adapterDied = adapter.signal.aborted || session.adapter !== adapter;
    if (failure !== null && !adapterDied) {
      this.publish(session, [session.projection.addNotice("error", `The turn failed: ${failure}`)]);
    }
    if (holdsQueue(stopReason)) session.queue.hold();
    // The next queued message starts before any await, so no send can slip in ahead of it; its turn's
    // marker is written before this one's clear, which then leaves it alone.
    const { sessionId } = session;
    if (!this.shuttingDown && !adapterDied && sessionId !== null) this.drainQueue(session, adapter, sessionId);
    if (!this.shuttingDown && !adapterDied) await this.clearTurnMarker(session, turnId);
    this.publishSession(session);
    // A next turn started (drained, or a late steer that drained meanwhile): this one is not a stop.
    if (session.turnId !== null) return;
    if (failure === null) this.emit(session, { type: "agent_stopped" });
    else this.emit(session, { type: "runtime_error", message: failure });
    this.scheduleIdle(session);
  }

  /** Clear the marker of turn `turnId`, or with null any marker no live turn owns (a turn cut before a
   *  restart). A marker another turn wrote since is kept. */
  private async clearTurnMarker(session: AcpWorktreeSession, turnId: string | null): Promise<void> {
    const { gitDir, worktreeId } = session.target;
    await this.serializeMarker(gitDir, async () => {
      const marker = await this.deps.turnMarkers.read(gitDir);
      if (!marker) return;
      if (turnId !== null ? marker.turnId !== turnId : this.sessions.get(worktreeId)?.turnId === marker.turnId) return;
      await this.deps.turnMarkers.clear(gitDir);
    });
  }

  private handleAdapterClosed(session: AcpWorktreeSession, adapter: AcpAdapterConnection): void {
    if (session.adapter !== adapter) return;
    log.warn(`[acp] worktreeId=${session.target.worktreeId} adapter exited unexpectedly`);
    void this.stopAdapter(session, "stopped", "The agent adapter exited; it restarts on the next message");
  }

  /** Detach and kill the current adapter, wait until every adapter stopped so far has exited, then publish `state`. */
  private async stopAdapter(
    session: AcpWorktreeSession,
    state: AgentChatAdapterState,
    error: string | null,
  ): Promise<void> {
    this.clearIdleTimer(session);
    const adapter = session.adapter;
    session.generation += 1;
    session.adapter = null;
    session.backgroundTasks = 0;
    session.state = state;
    session.error = error;
    this.cancelPending(session);
    if (adapter) {
      session.stopping = session.stopping
        .then(() => adapter.stop())
        .catch((error: unknown) => {
          log.warn(`[acp] worktreeId=${session.target.worktreeId} adapter stop failed: ${errorMessage(error)}`);
        });
    }
    await session.stopping;
    this.flushSubagentText(session);
    // The adapter's own end of what ran is dropped from here on (the generation moved): end it here.
    this.publish(session, session.projection.interruptRunning());
    this.publishSession(session);
  }

  private fail(session: AcpWorktreeSession, error: string): void {
    session.state = "failed";
    session.error = error;
    this.publishSnapshot(session);
  }

  private scheduleIdle(session: AcpWorktreeSession): void {
    this.clearIdleTimer(session);
    if (!this.mayStopIdle(session) || session.state !== "ready") return;
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      if (!this.mayStopIdle(session)) return;
      log.info(`[acp] worktreeId=${session.target.worktreeId} stopping idle adapter`);
      session.stoppedIdle = true;
      void this.stopAdapter(session, "stopped", null);
    }, this.idleTimeoutMs);
  }

  /** Nothing needs the adapter: no turn, no question, nothing left running in the background. */
  private mayStopIdle(session: AcpWorktreeSession): boolean {
    return (
      session.turnId === null &&
      session.pending.size === 0 &&
      session.backgroundTasks === 0 &&
      !session.projection.hasRunningWork
    );
  }

  private clearIdleTimer(session: AcpWorktreeSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }

  private reportPrintedPrUrls(session: AcpWorktreeSession, changes: AgentChatChange[]): void {
    for (const change of changes) {
      if ((change.type !== "item" && change.type !== "subagent_item") || change.item.type !== "tool_call") continue;
      const { status } = change.item;
      const key = changeKey(change);
      if (status === "pending" || status === "in_progress") {
        if (!session.toolCallStarts.has(key)) session.toolCallStarts.set(key, Date.now());
        continue;
      }
      const startedAt = session.toolCallStarts.get(key);
      session.toolCallStarts.delete(key);
      if (session.reportedPrToolCalls.has(key)) continue;
      const urls = printedPrUrls(change.item);
      if (urls.length === 0) continue;
      session.reportedPrToolCalls.add(key);
      this.emit(session, { type: "pr_urls_printed", urls, ...(startedAt === undefined ? {} : { startedAt }) });
    }
  }

  private emit(session: AcpWorktreeSession, event: DistributiveOmit<RuntimeEvent, "worktreeId">): void {
    if (this.shuttingDown) return;
    this.deps.emitRuntimeEvent({ ...event, worktreeId: session.target.worktreeId });
  }

  private buildSessionState(session: AcpWorktreeSession): AgentChatSession {
    return {
      agent: session.target.agent,
      sessionId: session.sessionId,
      adapter: session.state,
      error: session.error,
      running: session.turnId !== null,
      activeTurnId: session.turnId,
      activeTurnStartedAt: session.turnId === null ? null : session.turnStartedAt,
      lastStopReason: session.lastStopReason,
      waiting: session.pending.size > 0,
      canSteer: session.canSteer,
      queued: session.queue.list,
      queuePaused: session.queue.paused,
      configOptions: session.projection.configOptions,
      commands: session.projection.commands,
      usage: session.projection.usage,
    };
  }

  private buildSnapshot(session: AcpWorktreeSession): AgentChatSnapshot {
    return {
      epoch: session.projection.epoch,
      session: this.buildSessionState(session),
      ...session.projection.page(null, AGENT_CHAT_PAGE_SIZE),
      pending: session.projection.pendingRequests(),
    };
  }

  private broadcast(session: AcpWorktreeSession, event: AgentChatEvent): void {
    for (const listener of this.listeners.get(session.target.worktreeId) ?? []) listener(event);
  }

  private publish(session: AcpWorktreeSession, changes: AgentChatChange[]): void {
    for (const change of changes) {
      if (change.type === "subagent_item" && (change.item.type === "agent_message" || change.item.type === "thought")) {
        this.holdSubagentText(session, change);
        continue;
      }
      // The text a subagent wrote before this change of it goes first.
      if (change.type === "subagent_item") this.flushSubagentText(session);
      if (change.type === "session") this.publishSession(session);
      else this.broadcast(session, change);
    }
  }

  /** A subagent's text is not streamed as deltas: a client fetching its steps would miss the ones sent
   *  meanwhile. Each chunk replaces the item whole instead, coalesced to one send per throttle window. */
  private holdSubagentText(session: AcpWorktreeSession, change: SubagentItemChange): void {
    session.heldSubagentText.set(changeKey(change), change);
    session.subagentTextTimer ??= setTimeout(() => this.flushSubagentText(session), SUBAGENT_TEXT_THROTTLE_MS);
  }

  private flushSubagentText(session: AcpWorktreeSession): void {
    if (session.subagentTextTimer !== null) clearTimeout(session.subagentTextTimer);
    session.subagentTextTimer = null;
    const held = [...session.heldSubagentText.values()];
    session.heldSubagentText.clear();
    for (const change of held) this.broadcast(session, change);
  }

  private publishSession(session: AcpWorktreeSession): void {
    this.broadcast(session, { type: "session", session: this.buildSessionState(session) });
  }

  private publishSnapshot(session: AcpWorktreeSession): void {
    // Held text may be of the epoch this snapshot replaces; the snapshot makes clients fetch steps anew.
    if (session.subagentTextTimer !== null) clearTimeout(session.subagentTextTimer);
    session.subagentTextTimer = null;
    session.heldSubagentText.clear();
    this.broadcast(session, { type: "snapshot", snapshot: this.buildSnapshot(session) });
  }
}
