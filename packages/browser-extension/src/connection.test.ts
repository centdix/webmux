import { afterEach, expect, jest, test } from "bun:test";
import { BROWSER_CLOSE_CODES, BROWSER_HEARTBEAT_MS } from "@webmux/api-contract/browser";
import { Connection, type ConnectionState } from "./connection";

const RealWebSocket = globalThis.WebSocket;
let connection: Connection | undefined;

afterEach(() => {
  connection?.disconnect();
  jest.useRealTimers();
  globalThis.WebSocket = RealWebSocket;
});

function createConnection(onState: (state: ConnectionState) => void = () => {}): Connection {
  connection = new Connection({
    browser: () => ({ name: "Chrome 159", extensionVersion: "1.0.0" }),
    identity: () => ({ installId: "install", requested: true }),
    handle: async () => null,
    onState,
  });
  return connection;
}

test("racing wakeups share one socket, a dropped one is replaced, and a browser that was replaced stays away", async () => {
  let opened = 0;
  let closeCode = 1001;
  using server = Bun.serve({
    port: 0,
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response(null, { status: 400 })),
    websocket: {
      open: () => void opened++,
      message: (socket) => {
        socket.send(JSON.stringify({ type: "welcome" }));
        socket.close(closeCode);
      },
    },
  });
  const waiting = new Map<ConnectionState, () => void>();
  const reached = (state: ConnectionState) => new Promise<void>((resolve) => waiting.set(state, resolve));
  const wakeUp = () => connection!.connect(server.url.origin);
  createConnection((state) => waiting.get(state)?.());

  const dropped = reached("retrying");
  wakeUp();
  wakeUp();
  await dropped;
  expect(opened).toBe(1);

  closeCode = BROWSER_CLOSE_CODES.replaced;
  const replaced = reached("replaced");
  wakeUp();
  wakeUp();
  await replaced;
  expect(opened).toBe(2);
});

test("a slow upload keeps the connection, a stalled one does not", () => {
  jest.useFakeTimers();
  const sockets: SlowSocket[] = [];
  class SlowSocket {
    bufferedAmount = 0;
    onopen = () => {};
    onmessage = (_event: { data: string }) => {};
    constructor() {
      sockets.push(this);
    }
    send(text: string) {
      this.bufferedAmount += text.length;
    }
    close() {}
  }
  globalThis.WebSocket = SlowSocket as unknown as typeof WebSocket;
  const states: ConnectionState[] = [];
  createConnection((state) => states.push(state)).connect("http://webmux.test");
  const socket = sockets[0]!;
  socket.onopen();
  socket.onmessage({ data: JSON.stringify({ type: "welcome" }) });
  connection!.send({ type: "event", tabId: 1, method: "Tracing.dataCollected", params: "x".repeat(10_000) });

  for (let heartbeat = 0; heartbeat < 8; heartbeat++) {
    socket.bufferedAmount -= 1000;
    jest.advanceTimersByTime(BROWSER_HEARTBEAT_MS);
  }
  expect(states.at(-1)).toBe("connected");

  jest.advanceTimersByTime(4 * BROWSER_HEARTBEAT_MS);
  expect(states).toContain("retrying");
});
