import { describe, expect, it } from "bun:test";
import type { TerminalAttachTarget } from "../adapters/terminal";
import type { TerminalWsData, WsClient } from "../sockets/protocol";
import { createTerminalSocket, type TerminalSessions } from "../sockets/terminal-socket";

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

function fakeTerminal(calls: string[]): TerminalSessions {
  return {
    attach: async (attachId, _target, cols, rows) => {
      calls.push(`attach ${attachId} ${cols}x${rows}`);
    },
    detach: async (attachId) => {
      calls.push(`detach ${attachId}`);
    },
    write: (attachId, data) => {
      calls.push(`write ${attachId} ${data}`);
    },
    resize: (attachId, cols, rows) => {
      calls.push(`resize ${attachId} ${cols}x${rows}`);
    },
    sendKeys: async () => {},
    selectPane: async () => {},
    getScrollback: () => "",
    setCallbacks: () => {},
    clearCallbacks: (attachId) => {
      calls.push(`clearCallbacks ${attachId}`);
    },
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const target: TerminalAttachTarget = { ownerSessionName: "wm-proj", windowName: "wm-feature" };

function setup(resolved: Promise<{ worktreeId: string; attachTarget: TerminalAttachTarget }>): {
  socket: ReturnType<typeof createTerminalSocket>;
  calls: string[];
  ws: FakeWs;
  data: TerminalWsData;
} {
  const calls: string[] = [];
  const socket = createTerminalSocket({
    prefix: "proj",
    terminal: fakeTerminal(calls),
    resolveTerminalWorktree: () => resolved,
    disarmOneshot: () => {},
  });
  const data: TerminalWsData = { kind: "terminal", prefix: "proj", worktreeId: "wt", attach: { phase: "detached" } };
  return { socket, calls, ws: fakeWs(), data };
}

const resize = (cols: number, rows: number): string => JSON.stringify({ type: "resize", cols, rows });

describe("terminal socket", () => {
  it("applies a resize sent while the attach resolves once it is attached", async () => {
    const resolved = deferred<{ worktreeId: string; attachTarget: TerminalAttachTarget }>();
    const { socket, calls, ws, data } = setup(resolved.promise);

    const attaching = socket.handlers.message(ws, data, resize(80, 24));
    await socket.handlers.message(ws, data, resize(120, 40));
    resolved.resolve({ worktreeId: "wt", attachTarget: target });
    await attaching;

    expect(calls.map((call) => call.replace(/wt:[\w-]+/, "wt:id"))).toEqual([
      "attach wt:id 80x24",
      "resize wt:id 120x40",
    ]);
    expect(ws.sent).toEqual([JSON.stringify({ type: "attached" })]);
  });

  it("detaches a session whose client left while the attach resolved", async () => {
    const resolved = deferred<{ worktreeId: string; attachTarget: TerminalAttachTarget }>();
    const { socket, calls, ws, data } = setup(resolved.promise);

    const attaching = socket.handlers.message(ws, data, resize(80, 24));
    await socket.handlers.close(data, 1001, "");
    resolved.resolve({ worktreeId: "wt", attachTarget: target });
    await attaching;

    const attachId = calls[0]?.split(" ")[1];
    expect(calls).toEqual([`attach ${attachId} 80x24`, `detach ${attachId}`]);
    expect(ws.sent).toEqual([]);
  });

  it("detaches an attached session once however many times it is closed", async () => {
    const { socket, calls, ws, data } = setup(Promise.resolve({ worktreeId: "wt", attachTarget: target }));

    await socket.handlers.message(ws, data, resize(80, 24));
    await socket.handlers.close(data, 1001, "project removed");
    await socket.handlers.close(data, 1001, "project removed");

    const attachId = calls[0]?.split(" ")[1];
    expect(calls).toEqual([`attach ${attachId} 80x24`, `clearCallbacks ${attachId}`, `detach ${attachId}`]);
  });

  it("rejects input before the terminal is attached", async () => {
    const { socket, calls, ws, data } = setup(new Promise(() => {}));

    await socket.handlers.message(ws, data, JSON.stringify({ type: "input", data: "ls\r" }));

    expect(calls).toEqual([]);
    expect(ws.sent).toEqual([JSON.stringify({ type: "error", message: "Terminal not attached" })]);
  });

  it("reports a failed attach and closes with 1011", async () => {
    const { socket, ws, data } = setup(Promise.reject(new Error("No open tmux window found for worktree: feature")));

    await socket.handlers.message(ws, data, resize(80, 24));

    expect(ws.sent).toEqual([
      JSON.stringify({ type: "error", message: "No open tmux window found for worktree: feature" }),
    ]);
    expect(ws.closedWith).toEqual({ code: 1011, reason: "No open tmux window found for worktree: feature" });
  });
});
