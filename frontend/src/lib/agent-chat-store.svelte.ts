import { SvelteMap, SvelteSet } from "svelte/reactivity";
import {
  answerAgentChatElicitation,
  answerAgentChatPermission,
  cancelAgentChatQueuedMessage,
  cancelAgentChatTurn,
  connectAgentChatStream,
  editAgentChatQueuedMessage,
  fetchAgentChatHistory,
  fetchAgentChatSessions,
  fetchAgentChatSubagent,
  newAgentChatSession,
  resumeAgentChatSession,
  sendAgentChatMessage,
  sendAgentChatQueuedMessage,
  setAgentChatConfigOption,
} from "./api";
import {
  applyAgentChatEvent,
  applySubagentEvent,
  mergeSubagentPage,
  olderHistoryCursor,
  prependAgentChatHistory,
  type SubagentLoad,
  type SubagentSteps,
} from "./agent-chat";
import type {
  AgentChatElicitationAnswerRequest,
  AgentChatEvent,
  AgentChatSendMode,
  AgentChatSessionListResponse,
  AgentChatSnapshot,
} from "./types";
import { errorMessage } from "./utils";

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;

/** One worktree's ACP chat in the browser: the stream (snapshot, then events, reconnecting on
 *  drops), older pages on demand, and the actions the user takes. */
export class AgentChatStore {
  chat = $state<AgentChatSnapshot | null>(null);
  error = $state<string | null>(null);
  loadingOlder = $state(false);
  sending = $state(false);
  /** A `/new` or `/resume` is restarting the agent's session. */
  switching = $state<"new" | "resume" | null>(null);
  /** Permission and question ids whose answer is in flight. */
  readonly answering = new SvelteSet<string>();
  /** The steps of the subagents opened in this epoch, or whose steps the stream brought since. */
  subagentSteps = $state.raw<SubagentSteps>({});
  /** Where the fetch of each subagent's steps stands this epoch, by launching tool call id. */
  readonly subagentLoads = new SvelteMap<string, SubagentLoad>();

  /** Queued message ids whose send-now is in flight: a second click must not send it twice. */
  readonly #sendingQueued = new Set<string>();
  #disconnect: (() => void) | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectAttempts = 0;
  #stopped = false;

  constructor(
    readonly project: string,
    readonly worktreeId: string,
  ) {}

  /** Open the stream; the returned function closes it for good. */
  connect(): () => void {
    this.#stopped = false;
    this.#open();
    return () => {
      this.#stopped = true;
      if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
      this.#disconnect?.();
      this.#disconnect = null;
    };
  }

  #open(): void {
    this.#disconnect = connectAgentChatStream(this.project, this.worktreeId, {
      onEvent: (event) => {
        if (event.type === "snapshot") {
          this.#reconnectAttempts = 0;
          this.error = null;
        }
        this.#apply(event);
      },
      onError: (message) => {
        this.error = message;
      },
      onClose: () => {
        this.#disconnect = null;
        if (this.#stopped) return;
        const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.#reconnectAttempts, RECONNECT_MAX_MS);
        this.#reconnectAttempts += 1;
        this.#reconnectTimer = setTimeout(() => {
          this.#reconnectTimer = null;
          if (!this.#stopped) this.#open();
        }, delay);
      },
    });
  }

  #apply(event: AgentChatEvent): void {
    this.chat = applyAgentChatEvent(this.chat, event);
    this.subagentSteps = applySubagentEvent(this.subagentSteps, event);
    if (event.type === "snapshot") this.subagentLoads.clear();
  }

  /** A snapshot an action returned, unless the stream already brought this epoch's (and maybe newer events). */
  #applySnapshot(snapshot: AgentChatSnapshot): void {
    if (this.chat?.epoch !== snapshot.epoch) this.#apply({ type: "snapshot", snapshot });
  }

  async loadOlder(): Promise<void> {
    const before = olderHistoryCursor(this.chat);
    if (before === null || this.loadingOlder) return;
    this.loadingOlder = true;
    try {
      const page = await fetchAgentChatHistory(this.project, this.worktreeId, before);
      // A snapshot that arrived meanwhile moved the loaded page: this one would leave a gap.
      if (olderHistoryCursor(this.chat) === before) this.chat = prependAgentChatHistory(this.chat, page);
    } catch (error) {
      this.error = errorMessage(error);
    } finally {
      this.loadingOlder = false;
    }
  }

  /** Fetch the steps of the subagent `toolCallId` launched, once per epoch (the stream keeps them current),
   *  or again after a failed fetch. */
  async loadSubagent(toolCallId: string): Promise<void> {
    const epoch = this.chat?.epoch;
    const load = this.subagentLoads.get(toolCallId);
    if (!epoch || (load !== undefined && load !== "failed")) return;
    this.subagentLoads.set(toolCallId, "loading");
    try {
      const page = await fetchAgentChatSubagent(this.project, this.worktreeId, toolCallId);
      // A snapshot came meanwhile and started the epoch's loads over.
      if (this.chat?.epoch !== epoch) return;
      // The server is ahead: its snapshot is on the way.
      if (page.epoch !== epoch) {
        this.subagentLoads.delete(toolCallId);
        return;
      }
      this.subagentSteps = {
        ...this.subagentSteps,
        [toolCallId]: mergeSubagentPage(this.subagentSteps[toolCallId], page.items),
      };
      this.subagentLoads.set(toolCallId, page.hasMore ? "truncated" : "loaded");
    } catch {
      if (this.chat?.epoch === epoch) this.subagentLoads.set(toolCallId, "failed");
    }
  }

  /** Start a turn, or while one runs steer it in or queue it (`mode`). The user message, the turn's
   *  progress and the queue arrive on the stream. */
  async send(text: string, mode?: AgentChatSendMode): Promise<boolean> {
    const trimmed = text.trim();
    if (trimmed.length === 0 || this.sending) return false;
    this.sending = true;
    try {
      await sendAgentChatMessage(this.project, this.worktreeId, trimmed, mode);
      this.error = null;
      return true;
    } catch (error) {
      this.error = errorMessage(error);
      return false;
    } finally {
      this.sending = false;
    }
  }

  async editQueued(queuedId: string, text: string): Promise<boolean> {
    const trimmed = text.trim();
    if (trimmed.length === 0) return false;
    return await this.#run(() => editAgentChatQueuedMessage(this.project, this.worktreeId, queuedId, trimmed));
  }

  async cancelQueued(queuedId: string): Promise<void> {
    await this.#run(() => cancelAgentChatQueuedMessage(this.project, this.worktreeId, queuedId));
  }

  async sendQueuedNow(queuedId: string): Promise<void> {
    if (this.#sendingQueued.has(queuedId)) return;
    this.#sendingQueued.add(queuedId);
    try {
      await this.#run(() => sendAgentChatQueuedMessage(this.project, this.worktreeId, queuedId));
    } finally {
      this.#sendingQueued.delete(queuedId);
    }
  }

  async cancel(): Promise<void> {
    await this.#run(() => cancelAgentChatTurn(this.project, this.worktreeId));
  }

  async answerPermission(requestId: string, optionId: string): Promise<void> {
    await this.#answer(requestId, () => answerAgentChatPermission(this.project, this.worktreeId, requestId, optionId));
  }

  async answerElicitation(requestId: string, answer: AgentChatElicitationAnswerRequest): Promise<void> {
    await this.#answer(requestId, () => answerAgentChatElicitation(this.project, this.worktreeId, requestId, answer));
  }

  async setConfigOption(configId: string, value: string | boolean): Promise<void> {
    await this.#run(async () => {
      const session = await setAgentChatConfigOption(this.project, this.worktreeId, configId, value);
      if (this.chat) this.chat = { ...this.chat, session };
    });
  }

  /** `/new`: a fresh session (cancelling any running turn). */
  async newSession(): Promise<boolean> {
    return await this.#switch("new", async () =>
      this.#applySnapshot(await newAgentChatSession(this.project, this.worktreeId)),
    );
  }

  /** The agent's past sessions in this worktree, for `/resume`; the picker shows a failure itself. */
  listSessions(): Promise<AgentChatSessionListResponse> {
    return fetchAgentChatSessions(this.project, this.worktreeId);
  }

  async resumeSession(sessionId: string): Promise<void> {
    await this.#switch("resume", async () =>
      this.#applySnapshot(await resumeAgentChatSession(this.project, this.worktreeId, sessionId)),
    );
  }

  async #switch(kind: "new" | "resume", call: () => Promise<unknown>): Promise<boolean> {
    if (this.switching) return false;
    this.switching = kind;
    try {
      return await this.#run(call);
    } finally {
      this.switching = null;
    }
  }

  async #answer(requestId: string, call: () => Promise<void>): Promise<void> {
    if (this.answering.has(requestId)) return;
    this.answering.add(requestId);
    try {
      await this.#run(call);
    } finally {
      this.answering.delete(requestId);
    }
  }

  async #run(call: () => Promise<unknown>): Promise<boolean> {
    try {
      await call();
      this.error = null;
      return true;
    } catch (error) {
      this.error = errorMessage(error);
      return false;
    }
  }
}
