import { beforeEach, describe, expect, it } from "bun:test";
import {
  BROWSER_CLOSE_CODES,
  BROWSER_HEARTBEAT_MS,
  BROWSER_PROTOCOL_VERSION,
  RelayToClientSchema,
  RelayToExtensionSchema,
  type BrowserClientRequest,
  type BrowserInfo,
  type ExtensionRequest,
  type ExtensionToRelay,
  type RelayToClient,
} from "@webmux/api-contract";
import { BrowserRelay, type RelayConnection, type RelaySocket } from "../services/browser-relay-service";

const browser = (name: string): BrowserInfo => ({ name, extensionVersion: "1.0", origin: "http://localhost:5111" });

class FakeSocket implements RelaySocket {
  readonly sent: string[] = [];
  closeCode: number | null = null;
  send(data: string): void {
    this.sent.push(data);
  }
  close(code: number): void {
    this.closeCode ??= code;
  }
}

/** Time that only passes when a test says so. */
class FakeClock {
  private now = 0;
  private readonly timers = new Set<{ at: number; handler: () => void }>();
  readonly schedule = (handler: () => void, delayMs: number): (() => void) => {
    const timer = { at: this.now + delayMs, handler };
    this.timers.add(timer);
    return () => this.timers.delete(timer);
  };
  advance(ms: number): void {
    this.now += ms;
    for (const timer of [...this.timers]) {
      if (timer.at <= this.now && this.timers.delete(timer)) timer.handler();
    }
  }
}

let relay: BrowserRelay;
let clock: FakeClock;

/** Two minutes of a browser that is there: every delay of the relay passes. */
function passTime(extension: FakeExtension): void {
  for (let i = 0; i < 6; i++) {
    clock.advance(BROWSER_HEARTBEAT_MS);
    extension.say({ type: "ping" });
  }
}

beforeEach(() => {
  clock = new FakeClock();
  relay = new BrowserRelay(clock.schedule);
});

interface FakeExtension {
  socket: FakeSocket;
  connection: RelayConnection;
  say(message: ExtensionToRelay): void;
  /** Requests the relay sent since the last call. */
  requests(): { id: number; request: ExtensionRequest }[];
  /** Answer the only new request, which must be `method`. */
  answer(method: ExtensionRequest["method"], reply?: { result?: unknown; error?: string }): void;
}

/** `name` doubles as the install id. */
function connectBrowser(
  name = "Chrome 159",
  { protocol = BROWSER_PROTOCOL_VERSION, requested = true } = {},
): FakeExtension {
  const socket = new FakeSocket();
  const connection = relay.connectExtension(socket);
  let read = 0;
  const say = (message: ExtensionToRelay): void => connection.message(JSON.stringify(message));
  const requests: FakeExtension["requests"] = () => {
    const messages = socket.sent.slice(read).map((raw) => RelayToExtensionSchema.parse(JSON.parse(raw)));
    read = socket.sent.length;
    return messages.flatMap((message) => (message.type === "request" ? [message] : []));
  };
  say({ type: "hello", protocol, browser: browser(name), installId: name, requested });
  return {
    socket,
    connection,
    say,
    requests,
    answer(method, reply = { result: null }) {
      const sent = requests();
      expect(sent.map(({ request }) => request.method)).toEqual([method]);
      for (const { id } of sent) say({ type: "response", id, ...reply });
    },
  };
}

interface FakeClient {
  socket: FakeSocket;
  connection: RelayConnection | null;
  ask(id: number, request: BrowserClientRequest): void;
  /** Messages after `ready`. */
  received(): RelayToClient[];
}

function connectClient(worktreeId = "wt"): FakeClient {
  const socket = new FakeSocket();
  const connection = relay.connectClient(socket, { id: worktreeId, label: `label-${worktreeId}` });
  return {
    socket,
    connection,
    ask: (id, request) => connection?.message(JSON.stringify({ type: "request", id, request })),
    received: () =>
      socket.sent
        .map((raw) => RelayToClientSchema.parse(JSON.parse(raw)))
        .filter((message) => message.type !== "ready"),
  };
}

const send = (tabId: number, method = "Page.enable"): BrowserClientRequest => ({
  method: "tabs.send",
  params: { tabId, method },
});

describe("BrowserRelay", () => {
  it("gives clients that use the same request ids their own replies, and ignores malformed messages", () => {
    const extension = connectBrowser();
    const a = connectClient("a");
    const b = connectClient("b");
    a.ask(1, { method: "tabs.open", params: { url: "http://a" } });
    b.ask(1, { method: "tabs.open", params: { url: "http://b" } });
    for (const connection of [extension.connection, a.connection]) {
      for (const raw of ["not json", "null", '{"type":"request","id":"x"}', '{"type":"nope"}'])
        connection?.message(raw);
    }
    expect(a.received()).toEqual([]);

    const requests = extension.requests();
    expect(requests.map(({ request }) => request.params)).toEqual([
      { url: "http://a", worktree: { id: "a", label: "label-a" } },
      { url: "http://b", worktree: { id: "b", label: "label-b" } },
    ]);
    const [first, second] = requests;
    extension.say({ type: "response", id: second?.id ?? -1, error: "blocked" });
    extension.say({ type: "response", id: first?.id ?? -1, result: "tab a" });

    expect(a.received()).toEqual([{ type: "response", id: 1, result: "tab a" }]);
    expect(b.received()).toEqual([{ type: "response", id: 1, error: "blocked" }]);
  });

  it("answers a request it does not know, such as a newer CLI's, instead of leaving it hanging", () => {
    connectBrowser();
    const client = connectClient();
    client.connection?.message('{"type":"request","id":4,"request":{"method":"tabs.future","params":{}}}');
    expect(client.received()).toEqual([{ type: "response", id: 4, error: expect.stringContaining("same version") }]);
  });

  it("drops a browser that falls silent, so that it can connect again by itself", () => {
    const extension = connectBrowser();
    const client = connectClient();
    passTime(extension);
    expect(relay.status().state).toBe("connected");

    clock.advance(9 * BROWSER_HEARTBEAT_MS);

    expect(relay.status()).toEqual({ state: "disconnected" });
    expect(client.socket.closeCode).toBe(BROWSER_CLOSE_CODES.noBrowser);
    expect(Object.values<number | null>(BROWSER_CLOSE_CODES)).not.toContain(extension.socket.closeCode);
    expect(extension.socket.closeCode).not.toBeNull();
  });

  it("closes its clients when the browser drops, and new ones until it is back", () => {
    const extension = connectBrowser();
    const client = connectClient();
    client.ask(1, { method: "tabs.list", params: {} });

    extension.connection.close();

    expect(client.socket.closeCode).toBe(BROWSER_CLOSE_CODES.noBrowser);
    expect(connectClient().socket.closeCode).toBe(BROWSER_CLOSE_CODES.noBrowser);
    expect(relay.status()).toEqual({ state: "disconnected" });
  });

  it("replaces the browser when another connects, and survives the old one's late messages and close", () => {
    const old = connectBrowser("Chrome 1");
    const oldClient = connectClient();
    const replacement = connectBrowser("Chrome 2");
    expect(old.socket.closeCode).toBe(BROWSER_CLOSE_CODES.replaced);
    expect(oldClient.socket.closeCode).toBe(BROWSER_CLOSE_CODES.noBrowser);

    const client = connectClient();
    client.ask(7, { method: "tabs.list", params: {} });
    old.say({ type: "response", id: 1, result: "stale" });
    old.connection.close();
    oldClient.connection?.close();
    replacement.answer("tabs.list", { result: [] });

    expect(client.received()).toEqual([{ type: "response", id: 7, result: [] }]);
    expect(client.socket.closeCode).toBeNull();
    expect(relay.status()).toEqual({ state: "connected", browser: browser("Chrome 2") });
  });

  it("keeps the browser the user chose last when another one reconnects by itself", () => {
    connectBrowser("Asleep");
    const chosen = connectBrowser("Chosen");
    expect(connectBrowser("Asleep", { requested: false }).socket.closeCode).toBe(BROWSER_CLOSE_CODES.replaced);
    expect(chosen.socket.closeCode).toBeNull();

    // Its own reconnection takes over from the socket it lost.
    const back = connectBrowser("Chosen", { requested: false });
    expect(back.socket.closeCode).toBeNull();
    chosen.connection.close();
    expect(relay.status()).toEqual({ state: "connected", browser: browser("Chosen") });
  });

  it("reports an incompatible extension for a while, without displacing a working browser", () => {
    const outdated = connectBrowser("Chrome 1", { protocol: BROWSER_PROTOCOL_VERSION + 1 });
    expect(outdated.socket.closeCode).toBe(BROWSER_CLOSE_CODES.incompatible);
    expect(relay.status()).toEqual({ state: "incompatible", browser: browser("Chrome 1") });
    clock.advance(2 * 60_000);
    expect(relay.status()).toEqual({ state: "disconnected" });

    const working = connectBrowser("Chrome 2");
    connectBrowser("Chrome 1", { protocol: BROWSER_PROTOCOL_VERSION + 1 }).connection.close();
    expect(working.socket.closeCode).toBeNull();
    expect(relay.status()).toEqual({ state: "connected", browser: browser("Chrome 2") });
  });

  it("shares one attach between first sends, and sends events only to the tab's users", () => {
    const extension = connectBrowser();
    const [a, b, other] = [connectClient(), connectClient(), connectClient()];
    a.ask(1, send(5, "A.enable"));
    b.ask(1, send(5, "B.enable"));
    extension.answer("debugger.attach");
    expect(extension.requests().map(({ request }) => request)).toEqual([
      { method: "debugger.send", params: { tabId: 5, method: "A.enable" } },
      { method: "debugger.send", params: { tabId: 5, method: "B.enable" } },
    ]);

    const event = { type: "event", tabId: 5, method: "Page.loaded", params: {} } as const;
    const detached = { type: "detached", tabId: 5, reason: "canceled_by_user" } as const;
    extension.say(event);
    extension.say(detached);
    expect(a.received()).toEqual([event, detached]);
    expect(b.received()).toEqual([event, detached]);
    expect(other.received()).toEqual([]);

    // Attached again on the next command, whose failure reaches the client.
    a.ask(2, send(5));
    extension.answer("debugger.attach", { error: "Cannot attach" });
    expect(a.received().at(-1)).toEqual({ type: "response", id: 2, error: "Cannot attach" });
    a.ask(3, send(5));
    extension.answer("debugger.attach");
    extension.answer("debugger.send");
  });

  it("detaches a tab some time after its last client left, unless another uses it by then", () => {
    const extension = connectBrowser();
    const useTab = (): FakeClient => {
      const client = connectClient();
      client.ask(1, send(5));
      return client;
    };
    const first = useTab();
    extension.answer("debugger.attach");
    extension.answer("debugger.send");
    first.connection?.close();
    const second = useTab();
    passTime(extension);
    extension.answer("debugger.send");

    second.connection?.close();
    expect(extension.requests()).toEqual([]);
    passTime(extension);
    const [detach] = extension.requests();
    expect(detach?.request).toEqual({ method: "debugger.detach", params: { tabId: 5 } });

    // A command that arrives meanwhile waits for the detach, or it would reach a tab that is going away.
    const third = useTab();
    expect(extension.requests()).toEqual([]);
    extension.say({ type: "response", id: detach?.id ?? -1, result: null });
    extension.answer("debugger.attach");
    extension.answer("debugger.send", { result: "done" });
    expect(third.received()).toEqual([{ type: "response", id: 1, result: "done" }]);
  });
});
