import { describe, expect, it } from "bun:test";
import type { AgentChatEvent, AgentChatSnapshot } from "@webmux/api-contract";
import type { AgentChatListener } from "../services/acp-session-service";
import { createAgentChatSocket } from "../sockets/agent-chat-socket";
import type { AgentChatWsData } from "../sockets/protocol";

function snapshot(epoch: string): AgentChatSnapshot {
  return {
    epoch,
    session: {
      agent: "claude",
      sessionId: "s",
      adapter: "ready",
      error: null,
      running: false,
      activeTurnId: null,
      activeTurnStartedAt: null,
      lastStopReason: null,
      waiting: false,
      canSteer: false,
      queued: [],
      queuePaused: false,
      configOptions: [],
      commands: [],
      usage: null,
    },
    items: [],
    hasMore: false,
    pending: [],
  };
}

function fakeWs(): {
  sent: AgentChatEvent[];
  closed: [number, string] | null;
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
} {
  return {
    sent: [],
    closed: null,
    readyState: 1,
    send(data: string): void {
      this.sent.push(JSON.parse(data));
    },
    close(code = 1000, reason = ""): void {
      this.closed = [code, reason];
    },
  };
}

describe("createAgentChatSocket", () => {
  it("sends the snapshot first, then only the events after it", async () => {
    const listeners: AgentChatListener[] = [];
    const socket = createAgentChatSocket({
      prefix: "p",
      resolve: async (id) => ({ ok: true, data: `wt:${id}` }),
      attach: async () => {
        // Already part of the snapshot taken right after attach: not forwarded.
        for (const listener of listeners) listener({ type: "text_delta", itemId: "a", delta: "early" });
      },
      snapshot: (worktreeId) => snapshot(worktreeId),
      subscribe: (_worktreeId, listener) => {
        listeners.push(listener);
        return () => listeners.splice(listeners.indexOf(listener), 1);
      },
    });
    const ws = fakeWs();
    const data: AgentChatWsData = { kind: "chat", prefix: "p", worktreeId: "1", unsubscribe: null };
    socket.handlers.open(ws, data);
    await Bun.sleep(5);
    for (const listener of listeners) listener({ type: "text_delta", itemId: "a", delta: "late" });
    expect(ws.sent).toEqual([
      { type: "snapshot", snapshot: snapshot("wt:1") },
      { type: "text_delta", itemId: "a", delta: "late" },
    ]);
    socket.handlers.close(data, 1000, "");
    expect(listeners).toHaveLength(0);
  });

  it("sends the chat the server holds before its adapter starts, and streams the start", async () => {
    const listeners: AgentChatListener[] = [];
    const held: AgentChatSnapshot = {
      ...snapshot("held"),
      items: [{ id: "u", seq: 0, turnId: "t", type: "user_message", text: "hi", attachments: [] }],
    };
    let finishStart = (): void => {};
    const socket = createAgentChatSocket({
      prefix: "p",
      resolve: async (id) => ({ ok: true, data: id }),
      attach: () =>
        new Promise<void>((resolve) => {
          finishStart = resolve;
        }),
      snapshot: () => held,
      subscribe: (_worktreeId, listener) => {
        listeners.push(listener);
        return () => {};
      },
    });
    const ws = fakeWs();
    socket.handlers.open(ws, { kind: "chat", prefix: "p", worktreeId: "1", unsubscribe: null });
    await Bun.sleep(5);
    expect(ws.sent).toEqual([{ type: "snapshot", snapshot: held }]);

    const reloaded: AgentChatEvent = { type: "snapshot", snapshot: snapshot("reloaded") };
    for (const listener of listeners) listener(reloaded);
    finishStart();
    await Bun.sleep(5);
    expect(ws.sent).toEqual([{ type: "snapshot", snapshot: held }, reloaded]);
  });

  it("closes with the reason when the worktree does not chat over ACP", async () => {
    const socket = createAgentChatSocket({
      prefix: "p",
      resolve: async () => ({ ok: false, error: "not ACP" }),
      attach: async () => {},
      snapshot: () => null,
      subscribe: () => () => {},
    });
    const ws = fakeWs();
    socket.handlers.open(ws, { kind: "chat", prefix: "p", worktreeId: "1", unsubscribe: null });
    await Bun.sleep(5);
    expect(ws.closed).toEqual([1011, "not ACP"]);
  });
});
