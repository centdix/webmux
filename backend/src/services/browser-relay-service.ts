import {
  BROWSER_CLOSE_CODES,
  BROWSER_HEARTBEAT_MS,
  BROWSER_PROTOCOL_VERSION,
  ClientToRelaySchema,
  ExtensionToRelaySchema,
  type BrowserClientRequest,
  type BrowserInfo,
  type BrowserStatus,
  type ClientToRelay,
  type ExtensionRequest,
  type ExtensionToRelay,
  type RelayToClient,
  type RelayToExtension,
} from "@webmux/api-contract";
import type { z } from "zod";
import { log } from "../lib/log";
import { isRecord } from "../lib/type-guards";

/** How long a tab stays attached without scripts, so the debugging banner doesn't flicker between runs. */
const DETACH_DELAY_MS = 60_000;
/** How long a refused extension is reported. It retries well within that while it is still there. */
const INCOMPATIBLE_TTL_MS = 120_000;
/** A browser silent for this long is gone: its machine sleeps or lost its network, which closes no socket.
 *  Much longer than a heartbeat, because nothing is heard while a large screenshot or trace uploads. */
const SILENCE_LIMIT_MS = 9 * BROWSER_HEARTBEAT_MS;
/** WebSocket "going away". Not one of ours, so the extension connects again by itself. */
const GOING_AWAY = 1001;

/** The part of a WebSocket the relay drives. Closing it may call the connection's `close` synchronously. */
export interface RelaySocket {
  send(data: string): void;
  close(code: number, reason: string): void;
}

/** What the relay wants to hear about a socket it was handed. */
export interface RelayConnection {
  message(raw: string | Buffer): void;
  close(): void;
}

/** Runs `handler` once after `delayMs`, unless the returned function is called first. */
export type Schedule = (handler: () => void, delayMs: number) => () => void;

export interface BrowserClientWorktree {
  id: string;
  label: string;
}

type Hello = Extract<ExtensionToRelay, { type: "hello" }>;
type SessionMessage = Exclude<ExtensionToRelay, { type: "hello" | "ping" }>;
type Reply = Pick<Extract<ExtensionToRelay, { type: "response" }>, "error" | "result">;
type SendParams = Extract<BrowserClientRequest, { method: "tabs.send" }>["params"];

interface Client {
  socket: RelaySocket;
  worktree: BrowserClientWorktree;
}

interface Command {
  client: Client;
  id: number;
  params: SendParams;
}

type DebuggerState =
  | { phase: "detached" }
  | { phase: "attached" }
  /** Commands wait in `queue` for the extension's answer. */
  | { phase: "attaching" | "detaching"; queue: Command[] };

interface Tab {
  id: number;
  /** Connected clients that sent a command to the tab. */
  users: Set<Client>;
  debugger: DebuggerState;
  /** Set while the tab waits to be detached for lack of users. */
  cancelDetach: (() => void) | null;
}

const UNSUPPORTED_REQUEST =
  "This webmux server does not support this request. Check that the server and the CLI are the same version.";

const scheduleTimeout: Schedule = (handler, delayMs) => {
  const timer = setTimeout(handler, delayMs);
  return () => clearTimeout(timer);
};

/** `id` is the malformed message's own, when it has a usable one. */
type ParsedMessage<T> = { ok: true; data: T } | { ok: false; id: number | null };

function parseMessage<TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  raw: string | Buffer,
  sender: string,
): ParsedMessage<z.infer<TSchema>> {
  let json: unknown;
  try {
    json = JSON.parse(raw.toString());
  } catch {
    log.warn(`[browser] ignoring a message from the ${sender}: not JSON`);
    return { ok: false, id: null };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { ok: true, data: parsed.data };
  const issue = parsed.error.issues[0];
  log.warn(`[browser] ignoring a message from the ${sender}: ${issue?.path.join(".")}: ${issue?.message}`);
  const id = isRecord(json) && typeof json.id === "number" && Number.isInteger(json.id) ? json.id : null;
  return { ok: false, id };
}

function sendToExtension(socket: RelaySocket, message: RelayToExtension): void {
  socket.send(JSON.stringify(message));
}

function sendToClient(client: Client, message: RelayToClient): void {
  client.socket.send(JSON.stringify(message));
}

/** Everything that lives as long as one browser's connection. */
class BrowserSession {
  private readonly clients = new Set<Client>();
  private readonly tabs = new Map<number, Tab>();
  private readonly pending = new Map<number, (reply: Reply) => void>();
  private nextRequestId = 1;
  private cancelSilence: (() => void) | null = null;

  constructor(
    private readonly socket: RelaySocket,
    readonly browser: BrowserInfo,
    readonly installId: string,
    private readonly schedule: Schedule,
    private readonly onSilent: () => void,
  ) {
    this.heard();
  }

  /** The browser sent something, so it is still there. */
  heard(): void {
    this.cancelSilence?.();
    this.cancelSilence = this.schedule(this.onSilent, SILENCE_LIMIT_MS);
  }

  handle(message: SessionMessage): void {
    switch (message.type) {
      case "response": {
        const onReply = this.pending.get(message.id);
        this.pending.delete(message.id);
        onReply?.(message);
        return;
      }
      case "event":
        for (const client of this.tabs.get(message.tabId)?.users ?? []) sendToClient(client, message);
        return;
      case "detached": {
        const tab = this.tabs.get(message.tabId);
        // A tab being detached has no users to tell, and the pending answer settles it.
        if (!tab || tab.debugger.phase === "detaching") return;
        for (const client of tab.users) sendToClient(client, message);
        this.markDetached(tab, `The tab was detached: ${message.reason}`);
        return;
      }
    }
  }

  join(client: Client): void {
    this.clients.add(client);
    sendToClient(client, { type: "ready", browser: this.browser });
  }

  leave(client: Client): void {
    if (!this.clients.delete(client)) return;
    for (const tab of this.tabs.values()) {
      if (!tab.users.delete(client) || tab.users.size > 0) continue;
      switch (tab.debugger.phase) {
        case "detached":
          this.tabs.delete(tab.id);
          break;
        case "attaching":
        case "attached":
          tab.cancelDetach = this.schedule(() => this.detach(tab), DETACH_DELAY_MS);
          break;
        case "detaching":
          break;
      }
    }
  }

  handleClientRequest(client: Client, { id, request }: ClientToRelay): void {
    switch (request.method) {
      case "tabs.send":
        this.sendCommand({ client, id, params: request.params });
        return;
      case "tabs.open":
        this.requestFor(client, id, {
          method: "tabs.open",
          params: { url: request.params.url, worktree: client.worktree },
        });
        return;
      default:
        this.requestFor(client, id, request);
    }
  }

  /** Close every client. Their pending requests die with them. */
  end(reason: string): void {
    this.cancelSilence?.();
    for (const tab of this.tabs.values()) tab.cancelDetach?.();
    const clients = [...this.clients];
    this.clients.clear();
    for (const client of clients) client.socket.close(BROWSER_CLOSE_CODES.noBrowser, reason);
  }

  closeBrowser(code: number, reason: string): void {
    this.socket.close(code, reason);
  }

  private request(request: ExtensionRequest, onReply: (reply: Reply) => void): void {
    const id = this.nextRequestId++;
    this.pending.set(id, onReply);
    sendToExtension(this.socket, { type: "request", id, request });
  }

  private requestFor(client: Client, id: number, request: ExtensionRequest): void {
    this.request(request, (reply) => this.reply(client, id, reply));
  }

  reply(client: Client, id: number, { error, result }: Reply): void {
    if (this.clients.has(client)) sendToClient(client, { type: "response", id, error, result });
  }

  private sendCommand(command: Command): void {
    const { client, id, params } = command;
    let tab = this.tabs.get(params.tabId);
    if (!tab) {
      tab = { id: params.tabId, users: new Set(), debugger: { phase: "detached" }, cancelDetach: null };
      this.tabs.set(tab.id, tab);
    }
    tab.users.add(client);
    tab.cancelDetach?.();
    tab.cancelDetach = null;

    switch (tab.debugger.phase) {
      case "attached":
        this.requestFor(client, id, { method: "debugger.send", params });
        return;
      case "attaching":
      case "detaching":
        tab.debugger.queue.push(command);
        return;
      case "detached":
        this.attach(tab, [command]);
    }
  }

  private attach(tab: Tab, queue: Command[]): void {
    const attaching: DebuggerState = { phase: "attaching", queue };
    tab.debugger = attaching;
    this.request({ method: "debugger.attach", params: { tabId: tab.id } }, ({ error }) => {
      // Chrome detached the tab, or its users left for long enough, before this answer.
      if (tab.debugger !== attaching) return;
      if (error !== undefined) {
        this.markDetached(tab, error);
        return;
      }
      tab.debugger = { phase: "attached" };
      for (const { client, id, params } of queue) {
        if (this.clients.has(client)) this.requestFor(client, id, { method: "debugger.send", params });
      }
    });
  }

  private detach(tab: Tab): void {
    tab.cancelDetach = null;
    const queue: Command[] = [];
    tab.debugger = { phase: "detaching", queue };
    this.request({ method: "debugger.detach", params: { tabId: tab.id } }, () => {
      if (tab.users.size > 0) this.attach(tab, queue);
      else this.tabs.delete(tab.id);
    });
  }

  /** Fails the commands that waited for the tab. Its users stay, for when one of them attaches it again. */
  private markDetached(tab: Tab, error: string): void {
    const queue = tab.debugger.phase === "attaching" ? tab.debugger.queue : [];
    tab.debugger = { phase: "detached" };
    if (tab.users.size === 0) {
      tab.cancelDetach?.();
      this.tabs.delete(tab.id);
    }
    for (const { client, id } of queue) this.reply(client, id, { error });
  }
}

/** Routes messages between the one connected browser and any number of scripts (`webmux browser run`). */
export class BrowserRelay {
  private session: BrowserSession | null = null;
  private incompatible: { browser: BrowserInfo; cancelExpiry: () => void } | null = null;

  constructor(private readonly schedule: Schedule = scheduleTimeout) {}

  status(): BrowserStatus {
    if (this.session) return { state: "connected", browser: this.session.browser };
    if (this.incompatible) return { state: "incompatible", browser: this.incompatible.browser };
    return { state: "disconnected" };
  }

  /** Disconnect the browser, which then stays away until the user connects it again. */
  disconnect(): void {
    this.endSession("The browser was disconnected from the dashboard")?.closeBrowser(
      BROWSER_CLOSE_CODES.disconnected,
      "Disconnected from the dashboard",
    );
  }

  /** A browser extension opened `socket`. It becomes the connected browser with a compatible `hello`. */
  connectExtension(socket: RelaySocket): RelayConnection {
    let own: BrowserSession | null = null;
    return {
      message: (raw) => {
        if (own && own === this.session) own.heard();
        const parsed = parseMessage(ExtensionToRelaySchema, raw, "extension");
        if (!parsed.ok) return;
        const message = parsed.data;
        if (message.type === "ping") {
          sendToExtension(socket, { type: "pong" });
        } else if (message.type === "hello") {
          if (!own) own = this.acceptBrowser(socket, message);
        } else if (own && own === this.session) {
          own.handle(message);
        }
      },
      close: () => {
        // A replaced browser's late close must leave its replacement alone.
        if (!own || own !== this.session) return;
        log.info("[browser] the browser dropped");
        this.endSession("The browser disconnected");
      },
    };
  }

  /** A script opened `socket`; null when it was closed for lack of a browser. */
  connectClient(socket: RelaySocket, worktree: BrowserClientWorktree): RelayConnection | null {
    const { session } = this;
    if (!session) {
      socket.close(BROWSER_CLOSE_CODES.noBrowser, "No browser is connected");
      return null;
    }
    const client: Client = { socket, worktree };
    session.join(client);
    return {
      message: (raw) => {
        const parsed = parseMessage(ClientToRelaySchema, raw, "script");
        if (session !== this.session) return;
        if (parsed.ok) session.handleClientRequest(client, parsed.data);
        else if (parsed.id !== null) session.reply(client, parsed.id, { error: UNSUPPORTED_REQUEST });
      },
      close: () => session.leave(client),
    };
  }

  private acceptBrowser(
    socket: RelaySocket,
    { protocol, browser, installId, requested }: Hello,
  ): BrowserSession | null {
    this.incompatible?.cancelExpiry();
    this.incompatible = null;
    if (protocol !== BROWSER_PROTOCOL_VERSION) {
      log.warn(`[browser] refused ${browser.name}: protocol ${protocol}, expected ${BROWSER_PROTOCOL_VERSION}`);
      const cancelExpiry = this.schedule(() => {
        this.incompatible = null;
      }, INCOMPATIBLE_TTL_MS);
      this.incompatible = { browser, cancelExpiry };
      socket.close(BROWSER_CLOSE_CODES.incompatible, "The extension's version does not match the server's");
      return null;
    }
    // A browser that was asleep when the user connected this one comes back by itself: it must not take over.
    if (this.session && this.session.installId !== installId && !requested) {
      log.info(`[browser] refused ${browser.name}: another browser was connected since`);
      socket.close(BROWSER_CLOSE_CODES.replaced, "Another browser connected");
      return null;
    }
    this.endSession("Another browser connected")?.closeBrowser(
      BROWSER_CLOSE_CODES.replaced,
      "Another browser connected",
    );
    const session = new BrowserSession(socket, browser, installId, this.schedule, () => {
      log.warn(`[browser] dropping ${browser.name}: silent for ${SILENCE_LIMIT_MS / 1000}s`);
      this.endSession("The browser stopped responding")?.closeBrowser(GOING_AWAY, "No heartbeat");
    });
    this.session = session;
    log.info(`[browser] connected ${browser.name}, extension ${browser.extensionVersion}`);
    sendToExtension(socket, { type: "welcome" });
    return session;
  }

  /** Forget the connected browser and close its clients. Returns its session, null without one. */
  private endSession(reason: string): BrowserSession | null {
    const { session } = this;
    this.session = null;
    session?.end(reason);
    return session;
  }
}
