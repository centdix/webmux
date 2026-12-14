/** One ACP session: a pi `AgentSession` whose events are sent to the client as ACP `session/update`s. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  type AgentContext,
  type ContentBlock,
  RequestError,
  type SessionConfigOption,
  type SessionUpdate,
  type StopReason,
  type ToolCallContent,
  type ToolCallStatus,
} from "@agentclientprotocol/sdk";
import { createDialogs } from "./dialogs";
import {
  type AgentMessage,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionRuntime,
  type SessionEntry,
  bindExtensions,
  extensionLoadErrors,
  sessionCommands,
} from "./pi-sdk";
import {
  availableCommandsUpdate,
  bashExitCode,
  bashOutputUpdate,
  configOptions,
  customMessageNotice,
  eventNotice,
  extensionErrorText,
  isFileMutation,
  isRecord,
  MODEL_CONFIG_ID,
  modelValue,
  type NoticeSeverity,
  noticeUpdate,
  parseCompact,
  promptToPi,
  replayUpdates,
  storedDiff,
  textContent,
  THOUGHT_LEVEL_CONFIG_ID,
  toolCallStart,
  toolPath,
  toolResultText,
  usageUpdate,
} from "./translate";

type AssistantMessageEvent = Extract<AgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"];
type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;

/** What `_session/steering` answers: whether the running turn took the message. */
export type SteeringOutcome =
  | { outcome: "injected" }
  | { outcome: "failed" }
  | { outcome: "promptRequired"; reason: "noRunningTurn" }
  | { outcome: "startedNewTurn"; detached: true };

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export class PiAcpSession {
  private sent: Promise<void> = Promise.resolve();
  /** Prompts run one after the other. */
  private turns: Promise<unknown> = Promise.resolve();
  /** Bumped by `cancel`, which also cancels the prompts still waiting their turn. */
  private generation = 0;
  private running = false;
  private cancelled = false;
  private lastAssistant: AssistantMessage | null = null;
  private messageId: string | null = null;
  /** Tool calls reported to the client that have not finished. */
  private readonly toolCalls = new Map<string, ToolCallStatus>();
  private readonly bashOutput = new Map<string, string>();
  /** The file an edit or write changes, as it was before. */
  private readonly fileSnapshots = new Map<string, { path: string; oldText: string | null }>();
  /** The arguments of each running tool, which pi's end event does not repeat. */
  private readonly toolArgs = new Map<string, unknown>();
  /** A compaction that failed during the turn: pi gives up on the turn with it. */
  private compactionError: string | null = null;
  private lastUsage: string | null = null;
  /** Dismisses the extension dialogs: aborted by a cancel until the next turn starts, and for good on dispose. */
  private dialogs = new AbortController();
  private disposed = false;
  private readonly session: AgentSession;
  private readonly unsubscribe: () => void;

  constructor(
    readonly id: string,
    private readonly runtime: AgentSessionRuntime,
    private readonly client: AgentContext,
    private readonly cwd: string,
    /** The client answers form elicitations, which text dialogs need. */
    private readonly canElicit: boolean,
  ) {
    this.session = runtime.session;
    this.unsubscribe = this.session.subscribe((event) => this.handle(event));
  }

  /** Starts the session's extensions, whose dialogs and errors go to the client from then on. */
  start(): Promise<void> {
    return bindExtensions(this.session, {
      dialogs: createDialogs({
        client: this.client,
        sessionId: this.id,
        canElicit: this.canElicit,
        signal: () => this.dialogs.signal,
        flush: () => this.sent,
        notify: (text, severity) => this.notice(text, severity),
      }),
      onError: (error) => this.notice(extensionErrorText(error), "error"),
    });
  }

  /** Sends what the client shows of a session it just got: the context usage, the `/` commands a prompt can run, and
   *  the user's extensions that failed to load. */
  announce(): void {
    if (this.disposed) return;
    this.publishUsage();
    this.emit(availableCommandsUpdate(sessionCommands(this.session)));
    for (const { path, error } of extensionLoadErrors(this.runtime)) {
      this.notice(`pi could not load the extension ${path}: ${error}`, "error");
    }
  }

  /** Shuts the session down as pi does on quit. A running prompt ends `cancelled`, waiting ones never run. */
  async dispose(): Promise<void> {
    this.generation += 1;
    if (this.running) this.cancelled = true;
    this.disposed = true;
    // Also dismisses the dialogs extensions open while they shut down (`session_shutdown`).
    this.dialogs.abort();
    await this.runtime.dispose();
    this.unsubscribe();
  }

  /** Shows the stored history again, as `session/load` does before it answers. */
  async replay(entries: readonly SessionEntry[]): Promise<void> {
    for (const update of replayUpdates(entries, this.cwd)) this.emit(update);
    await this.sent;
  }

  prompt(blocks: readonly ContentBlock[]): Promise<StopReason> {
    const generation = this.generation;
    const turn = this.turns.then(() =>
      generation === this.generation ? this.runTurn(blocks, generation) : "cancelled",
    );
    this.turns = turn.catch(() => undefined);
    return turn;
  }

  async cancel(): Promise<void> {
    this.generation += 1;
    // The cancelled turn's extensions may open more dialogs before they stop: those are dismissed too.
    this.dialogs.abort();
    if (!this.running) return;
    this.cancelled = true;
    this.session.clearQueue();
    await this.session.abort();
  }

  /** A message for the running turn, which pi takes in after the current tool calls. */
  async steer(blocks: readonly ContentBlock[], idleBehavior: string | undefined): Promise<SteeringOutcome> {
    if (this.running && !this.cancelled && this.session.isStreaming) {
      const { text, images } = promptToPi(blocks);
      try {
        await this.session.steer(text, images, { source: "rpc" });
        return { outcome: "injected" };
      } catch {
        return { outcome: "failed" };
      }
    }
    if (idleBehavior === "promptRequired") return { outcome: "promptRequired", reason: "noRunningTurn" };
    this.prompt(blocks).catch((error: unknown) => this.notice(errorMessage(error), "error"));
    return { outcome: "startedNewTurn", detached: true };
  }

  async configOptions(): Promise<SessionConfigOption[]> {
    return configOptions({
      models: await this.session.modelRuntime.getAvailable(),
      model: this.session.model,
      thinkingLevels: this.session.getAvailableThinkingLevels(),
      thinkingLevel: this.session.thinkingLevel,
    });
  }

  async setConfigOption(configId: string, value: unknown): Promise<SessionConfigOption[]> {
    if (configId === MODEL_CONFIG_ID) {
      const model = (await this.session.modelRuntime.getAvailable()).find((entry) => modelValue(entry) === value);
      if (!model) throw RequestError.invalidParams(undefined, `Unknown model: ${String(value)}`);
      await this.session.setModel(model);
      this.publishUsage();
    } else if (configId === THOUGHT_LEVEL_CONFIG_ID) {
      const level = this.session.getAvailableThinkingLevels().find((entry) => entry === value);
      if (!level) throw RequestError.invalidParams(undefined, `Unknown thinking level: ${String(value)}`);
      this.session.setThinkingLevel(level);
    } else {
      throw RequestError.invalidParams(undefined, `Unknown config option: ${configId}`);
    }
    return this.configOptions();
  }

  /** Sends how full the context is, when it changed since the last time. */
  publishUsage(): void {
    const update = usageUpdate(this.session.getSessionStats());
    const key = update && JSON.stringify(update);
    if (!update || key === this.lastUsage) return;
    this.lastUsage = key;
    this.emit(update);
  }

  private async runTurn(blocks: readonly ContentBlock[], generation: number): Promise<StopReason> {
    // A run an extension started (a `sendUserMessage`, a custom message that triggers a turn) goes first: pi takes
    // no prompt while it streams.
    while (!this.session.isIdle) await this.session.waitForIdle();
    if (generation !== this.generation) return "cancelled";
    const { text, images } = promptToPi(blocks);
    const compact = images.length === 0 ? parseCompact(text) : null;
    this.beginTurn();
    let failure: unknown = null;
    try {
      if (compact) await this.session.compact(compact.instructions);
      else await this.session.prompt(text, { images, source: "rpc" });
    } catch (error) {
      failure = error;
    } finally {
      this.running = false;
      this.failUnfinishedToolCalls();
    }
    await this.sent;
    if (this.cancelled) return "cancelled";
    if (failure !== null) throw RequestError.internalError(undefined, errorMessage(failure));
    if (this.compactionError !== null) throw RequestError.internalError(undefined, this.compactionError);
    const last = this.lastAssistant;
    switch (last?.stopReason) {
      case "error":
        throw RequestError.internalError(undefined, last.errorMessage ?? "pi stopped with an error");
      case "aborted":
        return "cancelled";
      case "length":
        return "max_tokens";
      default:
        return "end_turn";
    }
  }

  private beginTurn(): void {
    if (this.dialogs.signal.aborted && !this.disposed) this.dialogs = new AbortController();
    this.cancelled = false;
    this.lastAssistant = null;
    this.compactionError = null;
    this.running = true;
  }

  private notice(text: string, severity: NoticeSeverity): void {
    this.emit(noticeUpdate(text, { severity }, randomUUID()));
  }

  private emit(update: SessionUpdate): void {
    this.sent = this.sent
      .then(() => this.client.notify("session/update", { sessionId: this.id, update }))
      .catch(() => undefined);
  }

  private handle(event: AgentSessionEvent): void {
    switch (event.type) {
      case "agent_start":
        // pi cannot abort a prompt still in its preflight (input hooks, credentials): stop it as its run starts.
        if (this.running && this.cancelled) void this.session.abort();
        break;
      case "compaction_end":
        if (this.running && event.errorMessage !== undefined && !event.willRetry) {
          this.compactionError = `Compaction failed: ${event.errorMessage}`;
        }
        this.eventNotice(event);
        break;
      case "message_start":
        if (event.message.role === "assistant") this.messageId = randomUUID();
        break;
      case "message_update":
        this.handleAssistantEvent(event.assistantMessageEvent);
        break;
      case "message_end": {
        const { message } = event;
        if (message.role === "assistant") this.lastAssistant = message;
        const notice = message.role === "custom" ? customMessageNotice(message, randomUUID()) : null;
        if (notice) this.emit(notice);
        this.publishUsage();
        break;
      }
      case "tool_execution_start":
        this.startToolExecution(event.toolCallId, event.toolName, event.args);
        break;
      case "tool_execution_update":
        this.updateToolExecution(event.toolCallId, event.toolName, event.partialResult);
        break;
      case "tool_execution_end":
        this.endToolExecution(event.toolCallId, event.toolName, event.result, event.isError);
        break;
      default:
        this.eventNotice(event);
    }
  }

  private eventNotice(event: AgentSessionEvent): void {
    const notice = eventNotice(event);
    if (notice) this.notice(notice.text, notice.severity);
  }

  private handleAssistantEvent(event: AssistantMessageEvent): void {
    const messageId = this.messageId;
    switch (event.type) {
      case "text_delta":
        this.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: event.delta }, messageId });
        break;
      case "thinking_delta":
        this.emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: event.delta }, messageId });
        break;
      case "toolcall_start": {
        const block = event.partial.content[event.contentIndex];
        if (block?.type === "toolCall" && block.id) this.reportToolCall(block.id, block.name, undefined, "pending");
        break;
      }
      case "toolcall_end":
        this.reportToolCall(event.toolCall.id, event.toolCall.name, event.toolCall.arguments, "pending");
        break;
    }
  }

  /** The first report of a call starts it; later ones update its status and arguments. */
  private reportToolCall(toolCallId: string, toolName: string, args: unknown, status: ToolCallStatus): void {
    const known = this.toolCalls.has(toolCallId);
    this.toolCalls.set(toolCallId, status);
    if (!known) {
      this.emit(toolCallStart({ toolCallId, toolName, args, status, cwd: this.cwd }));
      return;
    }
    if (args === undefined) return;
    const start = toolCallStart({ toolCallId, toolName, args, status, cwd: this.cwd });
    if (start.sessionUpdate !== "tool_call") return;
    const { title, rawInput, locations } = start;
    this.emit({ sessionUpdate: "tool_call_update", toolCallId, status, title, rawInput, locations });
  }

  private startToolExecution(toolCallId: string, toolName: string, args: unknown): void {
    this.toolArgs.set(toolCallId, args);
    if (isFileMutation(toolName)) {
      const path = toolPath(args, this.cwd);
      if (path !== null) this.fileSnapshots.set(toolCallId, { path, oldText: readText(path) });
    }
    this.reportToolCall(toolCallId, toolName, args, "in_progress");
  }

  private updateToolExecution(toolCallId: string, toolName: string, partialResult: unknown): void {
    if (toolName === "bash") {
      const delta = this.bashDelta(toolCallId, partialResult);
      if (delta) this.emit(bashOutputUpdate({ toolCallId, delta, status: "in_progress", exitCode: null }));
      return;
    }
    if (isFileMutation(toolName)) return;
    const text = toolResultText(partialResult);
    if (text)
      this.emit({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", content: textContent(text) });
  }

  private endToolExecution(toolCallId: string, toolName: string, result: unknown, isError: boolean): void {
    const status = isError ? "failed" : "completed";
    if (toolName === "bash") {
      const delta = this.bashDelta(toolCallId, result);
      this.emit(bashOutputUpdate({ toolCallId, delta, status, exitCode: bashExitCode(result, isError) }));
    } else {
      const diff = isError
        ? null
        : (this.fileDiff(toolCallId) ?? storedDiff(toolName, this.toolArgs.get(toolCallId), result, this.cwd));
      const line = isRecord(result) && isRecord(result.details) ? result.details.firstChangedLine : undefined;
      this.emit({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status,
        ...(diff
          ? { content: [diff], locations: [typeof line === "number" ? { path: diff.path, line } : { path: diff.path }] }
          : { content: textContent(toolResultText(result)), rawOutput: result }),
      });
    }
    this.toolCalls.delete(toolCallId);
    this.bashOutput.delete(toolCallId);
    this.fileSnapshots.delete(toolCallId);
    this.toolArgs.delete(toolCallId);
  }

  /** pi reports bash output whole each time; the client takes what is new. */
  private bashDelta(toolCallId: string, result: unknown): string {
    const text = toolResultText(result);
    const previous = this.bashOutput.get(toolCallId) ?? "";
    this.bashOutput.set(toolCallId, text);
    return text.startsWith(previous) ? text.slice(previous.length) : text;
  }

  private fileDiff(toolCallId: string): Extract<ToolCallContent, { type: "diff" }> | null {
    const snapshot = this.fileSnapshots.get(toolCallId);
    if (!snapshot) return null;
    const newText = readText(snapshot.path);
    if (newText === null || newText === snapshot.oldText) return null;
    return { type: "diff", path: snapshot.path, oldText: snapshot.oldText, newText };
  }

  /** A call whose arguments never finished streaming (an aborted or failed reply) never runs, so pi never ends it. */
  private failUnfinishedToolCalls(): void {
    for (const toolCallId of this.toolCalls.keys()) {
      this.emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
    }
    this.toolCalls.clear();
    this.bashOutput.clear();
    this.fileSnapshots.clear();
    this.toolArgs.clear();
  }
}
