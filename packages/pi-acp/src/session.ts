/** One ACP session: a pi `AgentSession` whose events are sent to the client as ACP `session/update`s. */
import { randomUUID } from "node:crypto";
import {
  type AgentContext,
  type ContentBlock,
  RequestError,
  type SessionConfigOption,
  type SessionUpdate,
  type StopReason,
} from "@agentclientprotocol/sdk";
import { z } from "zod";
import { createDialogs } from "./dialogs";
import {
  type AgentMessage,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionRuntime,
  type SessionEntry,
  bindExtensions,
  extensionLoadErrors,
  type SubagentChannel,
  sessionCommands,
} from "./pi-sdk";
import { AgentStream } from "./stream";
import { Subagents } from "./subagents";
import {
  availableCommandsUpdate,
  configOptions,
  customMessageNotice,
  eventNotice,
  extensionErrorText,
  MODEL_CONFIG_ID,
  modelValue,
  type NoticeSeverity,
  noticeUpdate,
  parseCompact,
  promptToPi,
  replayUpdates,
  THOUGHT_LEVEL_CONFIG_ID,
  usageUpdate,
} from "./translate";

const tasksSchema = z.object({ running: z.number() });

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

export class PiAcpSession {
  private sent: Promise<void> = Promise.resolve();
  /** Prompts run one after the other. */
  private turns: Promise<unknown> = Promise.resolve();
  /** Bumped by `cancel`, which also cancels the prompts still waiting their turn. */
  private generation = 0;
  private running = false;
  private cancelled = false;
  private lastAssistant: AssistantMessage | null = null;
  private readonly stream: AgentStream;
  private readonly subagents: Subagents;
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
    const emit = (update: SessionUpdate): void => this.emit(update);
    this.stream = new AgentStream({ cwd, emit });
    this.subagents = new Subagents({
      cwd,
      emit,
      isToolCallRunning: (toolCallId) => this.stream.isToolCallRunning(toolCallId),
    });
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
   *  the user's extensions that failed to load when `loadErrors` is set. */
  announce({ loadErrors }: { loadErrors: boolean }): void {
    if (this.disposed) return;
    this.publishUsage();
    this.emit(availableCommandsUpdate(sessionCommands(this.session)));
    if (!loadErrors) return;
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

  /** What an extension told of one of its subagents on pi's event bus. */
  subagent(channel: SubagentChannel, data: unknown): void {
    // A subagent of a closed session works on without a client to tell.
    if (!this.disposed) this.subagents.handle(channel, data);
  }

  /** What an extension told of its background tasks on pi's event bus: the client must not stop the adapter while
   *  some run. */
  tasks(data: unknown): void {
    const parsed = tasksSchema.safeParse(data);
    if (parsed.success && !this.disposed) this.notify("_webmux/background_tasks", { running: parsed.data.running });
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
      this.stream.failUnfinishedToolCalls();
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
    this.notify("session/update", { update });
  }

  /** Sends the client a notification about this session, after those before it. */
  private notify(method: string, params: Record<string, unknown>): void {
    this.sent = this.sent
      .then(() => this.client.notify(method, { sessionId: this.id, ...params }))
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
      case "message_end": {
        const { message } = event;
        if (message.role === "assistant") this.lastAssistant = message;
        const notice = message.role === "custom" ? customMessageNotice(message, randomUUID()) : null;
        if (notice) this.emit(notice);
        this.publishUsage();
        break;
      }
      default:
        this.stream.handle(event);
        if (event.type === "tool_execution_end") this.subagents.launchEnded(event.toolCallId);
        this.eventNotice(event);
    }
  }

  private eventNotice(event: AgentSessionEvent): void {
    const notice = eventNotice(event);
    if (notice) this.notice(notice.text, notice.severity);
  }
}
