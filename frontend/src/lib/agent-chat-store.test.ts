import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentMessage, bashToolCall, chatSnapshot, userMessage } from "../test-fixtures/agent-chat";
import type { AgentChatEvent } from "./types";

vi.mock("./api", () => ({
  answerAgentChatElicitation: vi.fn(),
  answerAgentChatPermission: vi.fn(),
  cancelAgentChatQueuedMessage: vi.fn(),
  cancelAgentChatTurn: vi.fn(),
  connectAgentChatStream: vi.fn(),
  editAgentChatQueuedMessage: vi.fn(),
  fetchAgentChatHistory: vi.fn(),
  fetchAgentChatSessions: vi.fn(),
  newAgentChatSession: vi.fn(),
  resumeAgentChatSession: vi.fn(),
  fetchAgentChatSubagent: vi.fn(),
  sendAgentChatMessage: vi.fn(),
  sendAgentChatQueuedMessage: vi.fn(),
  setAgentChatConfigOption: vi.fn(),
}));

import { AgentChatStore } from "./agent-chat-store.svelte";
import {
  answerAgentChatPermission,
  cancelAgentChatQueuedMessage,
  connectAgentChatStream,
  editAgentChatQueuedMessage,
  fetchAgentChatHistory,
  fetchAgentChatSubagent,
  newAgentChatSession,
  resumeAgentChatSession,
  sendAgentChatMessage,
  sendAgentChatQueuedMessage,
} from "./api";

type StreamCallbacks = Parameters<typeof connectAgentChatStream>[2];

let streams: StreamCallbacks[] = [];
const disconnect = vi.fn();

beforeEach(() => {
  streams = [];
  vi.mocked(connectAgentChatStream).mockImplementation((_project, _id, callbacks) => {
    streams.push(callbacks);
    return disconnect;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

function emit(event: AgentChatEvent, stream = streams.at(-1)): void {
  stream?.onEvent(event);
}

describe("AgentChatStore", () => {
  it("fetches a subagent's steps once per epoch and keeps the ones streamed meanwhile", async () => {
    const store = new AgentChatStore("p", "wt-1");
    store.connect();
    emit({ type: "snapshot", snapshot: chatSnapshot() });
    let resolvePage: (page: {
      epoch: string;
      items: ReturnType<typeof bashToolCall>[];
      hasMore: boolean;
    }) => void = () => {};
    vi.mocked(fetchAgentChatSubagent).mockReturnValue(new Promise((resolve) => (resolvePage = resolve)));
    const loading = store.loadSubagent("agent-1");
    expect(store.subagentLoads.get("agent-1")).toBe("loading");
    emit({ type: "subagent_item", parentToolCallId: "agent-1", item: bashToolCall(1, "b2", "pwd") });
    resolvePage({ epoch: "epoch-1", items: [bashToolCall(0, "b1", "ls")], hasMore: false });
    await loading;
    expect(store.subagentSteps["agent-1"]?.map((item) => item.id)).toEqual(["tool:b1", "tool:b2"]);
    expect(store.subagentLoads.get("agent-1")).toBe("loaded");

    await store.loadSubagent("agent-1");
    expect(fetchAgentChatSubagent).toHaveBeenCalledTimes(1);

    emit({ type: "snapshot", snapshot: chatSnapshot({ epoch: "epoch-2" }) });
    expect(store.subagentSteps).toEqual({});
    vi.mocked(fetchAgentChatSubagent).mockResolvedValue({ epoch: "epoch-1", items: [], hasMore: false });
    await store.loadSubagent("agent-1");
    expect(fetchAgentChatSubagent).toHaveBeenCalledTimes(2);
    // A page of the old epoch is stale.
    expect(store.subagentSteps).toEqual({});
    expect(store.subagentLoads.has("agent-1")).toBe(false);
  });

  it("still fetches the older steps of a subagent whose newer ones the stream brought first", async () => {
    const store = new AgentChatStore("p", "wt-1");
    store.connect();
    emit({ type: "snapshot", snapshot: chatSnapshot() });
    emit({ type: "subagent_item", parentToolCallId: "agent-1", item: bashToolCall(5, "b6", "pwd") });
    vi.mocked(fetchAgentChatSubagent).mockResolvedValue({
      epoch: "epoch-1",
      items: [bashToolCall(4, "b5", "ls"), { ...bashToolCall(5, "b6", "pwd"), status: "in_progress" }],
      hasMore: true,
    });
    await store.loadSubagent("agent-1");
    expect(fetchAgentChatSubagent).toHaveBeenCalledTimes(1);
    expect(store.subagentSteps["agent-1"]).toMatchObject([
      { id: "tool:b5", seq: 4 },
      { id: "tool:b6", seq: 5, status: "completed" },
    ]);
    expect(store.subagentLoads.get("agent-1")).toBe("truncated");
  });

  it("marks a failed subagent fetch for a retry instead of retrying on its own", async () => {
    const store = new AgentChatStore("p", "wt-1");
    store.connect();
    emit({ type: "snapshot", snapshot: chatSnapshot() });
    vi.mocked(fetchAgentChatSubagent).mockRejectedValueOnce(new Error("boom"));
    await store.loadSubagent("agent-1");
    expect(store.subagentLoads.get("agent-1")).toBe("failed");
    expect(store.error).toBeNull();
    expect(fetchAgentChatSubagent).toHaveBeenCalledTimes(1);

    vi.mocked(fetchAgentChatSubagent).mockResolvedValue({ epoch: "epoch-1", items: [], hasMore: false });
    await store.loadSubagent("agent-1");
    expect(fetchAgentChatSubagent).toHaveBeenCalledTimes(2);
    expect(store.subagentLoads.get("agent-1")).toBe("loaded");
  });

  it("builds the chat from the snapshot and the events that follow", () => {
    const store = new AgentChatStore("webmux", "wt-1");
    store.connect();
    expect(connectAgentChatStream).toHaveBeenCalledWith("webmux", "wt-1", expect.any(Object));

    emit({ type: "snapshot", snapshot: chatSnapshot({ items: [agentMessage(1, "Hel")] }) });
    emit({ type: "text_delta", itemId: "agent:1", delta: "lo" });
    expect(store.chat?.items[0]).toMatchObject({ text: "Hello" });
  });

  it("keeps the other items' objects while a message streams in", () => {
    const store = new AgentChatStore("webmux", "wt-1");
    store.connect();
    emit({ type: "snapshot", snapshot: chatSnapshot({ items: [userMessage(0, "hi"), agentMessage(1, "Hel")] }) });
    const [user, agent] = store.chat?.items ?? [];
    emit({ type: "text_delta", itemId: "agent:1", delta: "lo" });
    expect(store.chat?.items[0]).toBe(user);
    expect(store.chat?.items[1]).not.toBe(agent);
  });

  it("replaces the chat when a snapshot of a new epoch arrives", () => {
    const store = new AgentChatStore("webmux", "wt-1");
    store.connect();
    emit({ type: "snapshot", snapshot: chatSnapshot() });
    emit({ type: "snapshot", snapshot: chatSnapshot({ epoch: "epoch-2", items: [userMessage(0, "replayed")] }) });
    expect(store.chat?.epoch).toBe("epoch-2");
    expect(store.chat?.items).toHaveLength(1);
  });

  it("loads older pages before the first loaded item", async () => {
    const store = new AgentChatStore("webmux", "wt-1");
    store.connect();
    emit({ type: "snapshot", snapshot: chatSnapshot({ items: [agentMessage(50, "new")], hasMore: true }) });
    vi.mocked(fetchAgentChatHistory).mockResolvedValue({
      epoch: "epoch-1",
      items: [userMessage(49, "old")],
      hasMore: false,
    });

    await store.loadOlder();

    expect(fetchAgentChatHistory).toHaveBeenCalledWith("webmux", "wt-1", 50);
    expect(store.chat?.items.map((item) => item.seq)).toEqual([49, 50]);
    await store.loadOlder();
    expect(fetchAgentChatHistory).toHaveBeenCalledTimes(1);
  });

  it("drops an older page when a reconnect moved the loaded page meanwhile, instead of leaving a gap", async () => {
    const store = new AgentChatStore("webmux", "wt-1");
    store.connect();
    emit({ type: "snapshot", snapshot: chatSnapshot({ items: [agentMessage(100, "a")], hasMore: true }) });
    let resolvePage: (page: {
      epoch: string;
      items: ReturnType<typeof userMessage>[];
      hasMore: boolean;
    }) => void = () => {};
    vi.mocked(fetchAgentChatHistory).mockReturnValue(new Promise((resolve) => (resolvePage = resolve)));

    const loading = store.loadOlder();
    emit({ type: "snapshot", snapshot: chatSnapshot({ items: [agentMessage(120, "b")], hasMore: true }) });
    resolvePage({ epoch: "epoch-1", items: [userMessage(99, "old")], hasMore: true });
    await loading;

    expect(store.chat?.items.map((item) => item.seq)).toEqual([120]);
    expect(store.chat?.hasMore).toBe(true);
  });

  it("reconnects after the server closes the stream, and stops for good when closed", () => {
    vi.useFakeTimers();
    const store = new AgentChatStore("webmux", "wt-1");
    const close = store.connect();
    streams[0]?.onClose();
    vi.advanceTimersByTime(1_000);
    expect(connectAgentChatStream).toHaveBeenCalledTimes(2);

    close();
    expect(disconnect).toHaveBeenCalled();
    streams[1]?.onClose();
    vi.advanceTimersByTime(60_000);
    expect(connectAgentChatStream).toHaveBeenCalledTimes(2);
  });

  it("reports a failed send and keeps the text for a retry", async () => {
    vi.mocked(sendAgentChatMessage).mockRejectedValue(new Error("The agent is already working on a turn"));
    const store = new AgentChatStore("webmux", "wt-1");
    expect(await store.send("  hi  ")).toBe(false);
    expect(store.error).toBe("The agent is already working on a turn");

    vi.mocked(sendAgentChatMessage).mockResolvedValue({ delivery: "started", sessionId: "s", turnId: "t" });
    expect(await store.send("  hi  ")).toBe(true);
    expect(sendAgentChatMessage).toHaveBeenLastCalledWith("webmux", "wt-1", "hi", undefined);
    expect(store.error).toBeNull();
  });

  it("sends with a mode, and edits, removes and sends queued messages", async () => {
    vi.mocked(sendAgentChatMessage).mockResolvedValue({ delivery: "queued", queuedId: "q1" });
    vi.mocked(editAgentChatQueuedMessage).mockResolvedValue();
    vi.mocked(cancelAgentChatQueuedMessage).mockResolvedValue();
    vi.mocked(sendAgentChatQueuedMessage).mockResolvedValue({ delivery: "steered", sessionId: "s", turnId: "t" });
    const store = new AgentChatStore("webmux", "wt-1");

    expect(await store.send("later", "queue")).toBe(true);
    expect(sendAgentChatMessage).toHaveBeenLastCalledWith("webmux", "wt-1", "later", "queue");
    expect(await store.editQueued("q1", "  sooner  ")).toBe(true);
    expect(editAgentChatQueuedMessage).toHaveBeenCalledWith("webmux", "wt-1", "q1", "sooner");
    expect(await store.editQueued("q1", "   ")).toBe(false);
    await store.sendQueuedNow("q1");
    expect(sendAgentChatQueuedMessage).toHaveBeenCalledWith("webmux", "wt-1", "q1");

    vi.mocked(cancelAgentChatQueuedMessage).mockRejectedValue(new Error("No queued message: q1"));
    await store.cancelQueued("q1");
    expect(store.error).toBe("No queued message: q1");
  });

  it("sends a queued message now once, however often it is clicked while in flight", async () => {
    let resolve: () => void = () => {};
    vi.mocked(sendAgentChatQueuedMessage).mockReturnValue(
      new Promise((r) => (resolve = () => r({ delivery: "steered", sessionId: "s", turnId: "t" }))),
    );
    const store = new AgentChatStore("webmux", "wt-1");
    const first = store.sendQueuedNow("q1");
    await store.sendQueuedNow("q1");
    resolve();
    await first;
    expect(sendAgentChatQueuedMessage).toHaveBeenCalledTimes(1);
  });

  it("marks a request busy while its answer is in flight", async () => {
    let resolve: () => void = () => {};
    vi.mocked(answerAgentChatPermission).mockReturnValue(new Promise<void>((r) => (resolve = r)));
    const store = new AgentChatStore("webmux", "wt-1");
    const answering = store.answerPermission("perm:1", "allow");
    expect(store.answering.has("perm:1")).toBe(true);
    resolve();
    await answering;
    expect(store.answering.has("perm:1")).toBe(false);
  });

  it("applies the snapshot a new session returns, unless the stream already brought it", async () => {
    const store = new AgentChatStore("p", "wt-1");
    store.connect();
    emit({ type: "snapshot", snapshot: chatSnapshot({ items: [userMessage(0, "hi")] }) });
    vi.mocked(newAgentChatSession).mockResolvedValue(chatSnapshot({ epoch: "epoch-2", items: [] }));
    expect(await store.newSession()).toBe(true);
    expect(newAgentChatSession).toHaveBeenCalledWith("p", "wt-1");
    expect(store.chat).toMatchObject({ epoch: "epoch-2", items: [] });

    emit({ type: "snapshot", snapshot: chatSnapshot({ epoch: "epoch-3", items: [] }) });
    emit({ type: "item", item: userMessage(0, "after") });
    vi.mocked(resumeAgentChatSession).mockResolvedValue(chatSnapshot({ epoch: "epoch-3", items: [] }));
    await store.resumeSession("s-old");
    expect(resumeAgentChatSession).toHaveBeenCalledWith("p", "wt-1", "s-old");
    expect(store.chat?.items).toHaveLength(1);
  });

  it("marks the chat as switching while a new or resumed session starts, once at a time", async () => {
    const store = new AgentChatStore("p", "wt-1");
    let resolve!: (snapshot: ReturnType<typeof chatSnapshot>) => void;
    vi.mocked(newAgentChatSession).mockReturnValue(new Promise((r) => (resolve = r)));
    const started = store.newSession();
    expect(store.switching).toBe("new");
    expect(await store.resumeSession("s-old")).toBeUndefined();
    expect(resumeAgentChatSession).not.toHaveBeenCalled();
    resolve(chatSnapshot({ epoch: "epoch-2" }));
    expect(await started).toBe(true);
    expect(store.switching).toBeNull();
  });

  it("shows a failed new session as the chat error", async () => {
    const store = new AgentChatStore("p", "wt-1");
    vi.mocked(newAgentChatSession).mockRejectedValue(new Error("adapter down"));
    expect(await store.newSession()).toBe(false);
    expect(store.error).toBe("adapter down");
  });
});
