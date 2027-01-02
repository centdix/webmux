import type { hubApiPaths } from "@webmux/api-contract";
import {
  BROWSER_CLOSE_CODES,
  BROWSER_HEARTBEAT_MS,
  BROWSER_MAX_MESSAGE_BYTES,
  BROWSER_PROTOCOL_VERSION,
  RelayToExtensionSchema,
  type BrowserInfo,
  type ExtensionRequest,
  type ExtensionToRelay,
} from "@webmux/api-contract/browser";
import { errorText } from "./debugger";

// Typed against the contract rather than imported: its root would bundle the whole REST contract.
const SOCKET_PATH: (typeof hubApiPaths)["browserExtensionSocket"] = "/api/browser/extension";

const WELCOME_TIMEOUT_MS = 10_000;
const MAX_RETRY_DELAY_MS = 15_000;
const MAX_SILENT_HEARTBEATS = 3;

/** `replaced` and `disconnected` are final: only the user connects again. */
export type ConnectionState = "connecting" | "connected" | "retrying" | "incompatible" | "replaced" | "disconnected";

type Hello = Extract<ExtensionToRelay, { type: "hello" }>;

export interface ConnectionHandlers {
  browser: () => Omit<BrowserInfo, "origin">;
  identity: () => Pick<Hello, "installId" | "requested">;
  handle: (request: ExtensionRequest) => Promise<unknown>;
  onState: (state: ConnectionState) => void;
}

/** The one socket to the relay, and its retries. */
export class Connection {
  private state: ConnectionState = "disconnected";
  private origin: string | null = null;
  private socket: WebSocket | null = null;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  /** Whether the relay sent anything since the last heartbeat. */
  private heard = false;
  /** Bytes given to the socket so far; `bufferedAmount` of them still wait for the network. */
  private queuedBytes = 0;

  constructor(private readonly handlers: ConnectionHandlers) {}

  /** Safe to call on every wakeup: keeps a live socket to this origin, and cuts a pending retry short. */
  connect(origin: string): void {
    if (this.socket && this.origin === origin) return;
    if (this.origin !== origin) {
      this.failures = 0;
      this.origin = origin;
      this.setState("connecting");
    }
    this.open(origin);
  }

  disconnect(): void {
    if (this.origin !== null) this.stop("disconnected");
  }

  send(message: ExtensionToRelay): void {
    if (this.state === "connected" && this.socket) this.write(this.socket, message);
  }

  private open(origin: string): void {
    this.dropSocket();
    const socket = new WebSocket(origin.replace(/^http/, "ws") + SOCKET_PATH);
    this.socket = socket;
    this.queuedBytes = 0;
    this.timer = setTimeout(() => this.closed(), WELCOME_TIMEOUT_MS);
    const send = (message: ExtensionToRelay) => this.write(socket, message);

    socket.onopen = () =>
      send({
        type: "hello",
        protocol: BROWSER_PROTOCOL_VERSION,
        browser: { ...this.handlers.browser(), origin },
        ...this.handlers.identity(),
      });

    socket.onclose = (event) => {
      if (this.socket === socket) this.closed(event.code);
    };

    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.heard = true;
      const raw = JSON.parse(String(event.data));
      const parsed = RelayToExtensionSchema.safeParse(raw);
      if (!parsed.success) {
        if (raw.type !== "request") return;
        const error = `The webmux extension cannot do "${raw.request?.method}" as asked. It may need an update.`;
        return send({ type: "response", id: raw.id, error, result: null });
      }
      const message = parsed.data;
      switch (message.type) {
        case "welcome":
          clearTimeout(this.timer);
          this.failures = 0;
          this.setState("connected");
          this.startHeartbeat(socket);
          return;
        case "pong":
          return;
        case "request":
          this.handlers.handle(message.request).then(
            (result) => send({ type: "response", id: message.id, result }),
            (error) => send({ type: "response", id: message.id, error: errorText(error) }),
          );
      }
    };
  }

  private write(socket: WebSocket, message: ExtensionToRelay): void {
    // The answer to a request from before a reconnection.
    if (this.socket !== socket) return;
    const text = JSON.stringify(message);
    // A character takes up to 3 bytes, so most messages need no exact count.
    if (text.length * 3 > BROWSER_MAX_MESSAGE_BYTES && new Blob([text]).size > BROWSER_MAX_MESSAGE_BYTES) {
      if (message.type === "response") {
        const error = `The result is too large: webmux accepts up to ${BROWSER_MAX_MESSAGE_BYTES / 1024 / 1024} MB. Ask for less at a time.`;
        this.write(socket, { type: "response", id: message.id, error, result: null });
      } else {
        console.warn(`Dropped a ${message.type} message over the size limit`);
      }
      return;
    }
    const buffered = socket.bufferedAmount;
    socket.send(text);
    this.queuedBytes += socket.bufferedAmount - buffered;
  }

  /** A ping waits behind a large reply, so a late pong alone does not mean that the connection is dead. */
  private startHeartbeat(socket: WebSocket): void {
    let silent = 0;
    let waiting = 0;
    let uploaded = 0;
    this.heartbeat = setInterval(() => {
      const uploadedNow = this.queuedBytes - socket.bufferedAmount;
      // Without a backlog, the system accepts small messages even when the network is gone.
      const uploading = waiting > 0 && uploadedNow > uploaded;
      silent = this.heard || uploading ? 0 : silent + 1;
      if (silent === MAX_SILENT_HEARTBEATS) return this.closed();
      this.heard = false;
      uploaded = uploadedNow;
      waiting = socket.bufferedAmount;
      this.write(socket, { type: "ping" });
    }, BROWSER_HEARTBEAT_MS);
  }

  private closed(code?: number): void {
    switch (code) {
      case BROWSER_CLOSE_CODES.replaced:
        return this.stop("replaced");
      case BROWSER_CLOSE_CODES.disconnected:
        return this.stop("disconnected");
      case BROWSER_CLOSE_CODES.incompatible:
        this.dropSocket();
        // No timer: the next alarm retries.
        return this.setState("incompatible");
    }
    this.dropSocket();
    this.setState("retrying");
    const delay = Math.min(1000 * 2 ** this.failures++, MAX_RETRY_DELAY_MS);
    this.timer = setTimeout(() => this.origin && this.open(this.origin), delay);
  }

  private stop(state: "replaced" | "disconnected"): void {
    this.dropSocket();
    this.origin = null;
    this.setState(state);
  }

  /** Forgets the socket at once: closing one whose network is gone can take minutes. */
  private dropSocket(): void {
    clearTimeout(this.timer);
    clearInterval(this.heartbeat);
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  private setState(state: ConnectionState): void {
    if (state === this.state) return;
    this.state = state;
    this.handlers.onState(state);
  }
}
