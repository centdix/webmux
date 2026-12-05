import { describe, expect, it } from "bun:test";
import type { CodexAppServerNotification } from "../adapters/codex-app-server";
import type { AgentsUiWorktreeConversationResponse } from "../domain/agents-ui";
import { createAgentsSocket, type AgentsConversationLoadResult } from "../sockets/agents-socket";
import type { AgentsWsData, WsClient } from "../sockets/protocol";

interface FakeWs extends WsClient {
  sent: string[];
  closedWith: { code?: number; reason?: string } | null;
}

function fakeWs(): FakeWs {
  const ws: FakeWs = {
    readyState: 1,
    sent: [],
    closedWith: null,
    send(data) {
      ws.sent.push(data);
    },
    close(code, reason) {
      ws.closedWith = { code, reason };
    },
  };
  return ws;
}

function conversation(
  provider: AgentsUiWorktreeConversationResponse["conversation"]["provider"] = "codexAppServer",
): AgentsUiWorktreeConversationResponse {
  return {
    worktree: {
      branch: "feature",
      path: "/repo/feature",
      archived: false,
      profile: null,
      agentName: "codex",
      agentLabel: "Codex",
      agentTerminalStale: false,
      mux: true,
      status: "idle",
      dirty: false,
      unpushed: false,
      services: [],
      prs: [],
      creating: false,
      creationPhase: null,
      conversation: null,
    },
    conversation: {
      provider,
      conversationId: "thread-1",
      cwd: "/repo/feature",
      running: false,
      activeTurnId: null,
      messages: [],
    },
  };
}

function delta(text: string): CodexAppServerNotification {
  return {
    method: "item/agentMessage/delta",
    params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", delta: text },
  };
}

function setup(loaded: Promise<AgentsConversationLoadResult>): {
  socket: ReturnType<typeof createAgentsSocket>;
  listeners: Set<(notification: CodexAppServerNotification) => void>;
  claudeSubscriptions: Set<string>;
  data: AgentsWsData;
} {
  const claudeSubscriptions = new Set<string>();
  const listeners = new Set<(notification: CodexAppServerNotification) => void>();
  const socket = createAgentsSocket({
    prefix: "proj",
    loadConversation: () => loaded,
    codexNotifications: {
      onNotification: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    claudeStream: {
      subscribe: (conversationId) => {
        claudeSubscriptions.add(conversationId);
        return () => {
          claudeSubscriptions.delete(conversationId);
        };
      },
    },
  });
  const data: AgentsWsData = { kind: "agents", prefix: "proj", worktreeId: "wt", unsubscribe: null };
  return { socket, listeners, claudeSubscriptions, data };
}

const emit = (
  listeners: Set<(notification: CodexAppServerNotification) => void>,
  n: CodexAppServerNotification,
): void => {
  for (const listener of listeners) listener(n);
};

describe("agents socket", () => {
  it("streams codex notifications sent while the conversation loads, in order", async () => {
    let finishLoad: (result: AgentsConversationLoadResult) => void = () => {};
    const { socket, listeners, data } = setup(new Promise((resolve) => (finishLoad = resolve)));
    const ws = fakeWs();

    socket.handlers.open(ws, data);
    emit(listeners, delta("Hel"));
    finishLoad({ ok: true, data: conversation() });
    await Bun.sleep(0);
    emit(listeners, delta("lo"));

    const events: unknown[] = ws.sent.map((raw) => JSON.parse(raw));
    expect(events).toMatchObject([
      { type: "messageDelta", delta: "Hel" },
      { type: "messageDelta", delta: "lo" },
    ]);
  });

  it("stops listening when the client leaves before the conversation loads", async () => {
    let finishLoad: (result: AgentsConversationLoadResult) => void = () => {};
    const { socket, listeners, data } = setup(new Promise((resolve) => (finishLoad = resolve)));
    const ws = fakeWs();

    socket.handlers.open(ws, data);
    socket.handlers.close(data, 1001, "");
    finishLoad({ ok: true, data: conversation() });
    await Bun.sleep(0);

    expect(listeners.size).toBe(0);
    expect(ws.sent).toEqual([]);
  });

  it("reports a conversation that fails to load and closes with 1011", async () => {
    const { socket, listeners, data } = setup(Promise.resolve({ ok: false, message: "Worktree not found: wt" }));
    const ws = fakeWs();

    socket.handlers.open(ws, data);
    await Bun.sleep(0);

    expect(ws.sent).toEqual([JSON.stringify({ type: "error", message: "Worktree not found: wt" })]);
    expect(ws.closedWith).toEqual({ code: 1011, reason: "Worktree not found: wt" });
    expect(listeners.size).toBe(0);
    expect(data.unsubscribe).toBeNull();
  });

  it("follows a Claude conversation through its stream instead of codex notifications", async () => {
    const { socket, listeners, claudeSubscriptions, data } = setup(
      Promise.resolve({ ok: true, data: conversation("claudeCode") }),
    );

    socket.handlers.open(fakeWs(), data);
    await Bun.sleep(0);
    expect(listeners.size).toBe(0);
    expect([...claudeSubscriptions]).toEqual(["thread-1"]);

    socket.handlers.close(data, 1000, "");
    expect(claudeSubscriptions.size).toBe(0);
  });
});
