import type { ServerWebSocket } from "bun";
import type { AgentsUiConversationEvent } from "../domain/agents-ui";
import { isRecord, isStringArray } from "../lib/type-guards";

// --- WebSocket protocol data ---
export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface TerminalAttaching {
  phase: "attaching";
  /** Latest size a client reported while its attach was still resolving. */
  pendingSize: TerminalSize | null;
}

/** A terminal socket attaches on the client's first resize, which reports its real size. */
export type TerminalAttachState = { phase: "detached" } | TerminalAttaching | { phase: "attached"; attachId: string };

export interface TerminalWsData {
  kind: "terminal";
  prefix: string;
  worktreeId: string;
  attach: TerminalAttachState;
}

export interface AgentsWsData {
  kind: "agents";
  prefix: string;
  worktreeId: string;
  /** Stops the socket's conversation stream; null once stopped. */
  unsubscribe: (() => void) | null;
}

/** The ACP chat stream of one worktree (`/ws/agents/worktrees/:id/chat`). */
export interface AgentChatWsData {
  kind: "chat";
  prefix: string;
  worktreeId: string;
  /** Stops the socket's subscription; null once stopped. */
  unsubscribe: (() => void) | null;
}

export type WsData = TerminalWsData | AgentsWsData | AgentChatWsData;

export interface WsHandlers {
  open(ws: ServerWebSocket<WsData>): void;
  message(ws: ServerWebSocket<WsData>, message: string | Buffer): void | Promise<void>;
  close(ws: ServerWebSocket<WsData>, code: number, reason: string): void | Promise<void>;
}

type WsInboundMessage =
  | { type: "input"; data: string }
  | { type: "sendKeys"; hexBytes: string[] }
  | { type: "selectPane"; pane: number }
  | { type: "resize"; cols: number; rows: number; initialPane?: number };

type WsOutboundMessage =
  | { type: "attached" }
  | { type: "output"; data: string }
  | { type: "exit"; exitCode: number }
  | { type: "error"; message: string }
  | { type: "scrollback"; data: string };

export function parseWsMessage(raw: string | Buffer): WsInboundMessage | null {
  try {
    const str = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    const m: unknown = JSON.parse(str);
    if (!isRecord(m)) return null;
    switch (m.type) {
      case "input":
        return typeof m.data === "string" ? { type: "input", data: m.data } : null;
      case "sendKeys":
        return isStringArray(m.hexBytes) ? { type: "sendKeys", hexBytes: m.hexBytes } : null;
      case "selectPane":
        return typeof m.pane === "number" ? { type: "selectPane", pane: m.pane } : null;
      case "resize":
        return typeof m.cols === "number" && typeof m.rows === "number"
          ? {
              type: "resize",
              cols: m.cols,
              rows: m.rows,
              initialPane: typeof m.initialPane === "number" ? m.initialPane : undefined,
            }
          : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** Send a WsOutboundMessage. Hot-path messages (output/scrollback) use a
 *  single-character prefix to avoid JSON encode/decode overhead, and are
 *  compressed when the client negotiated permessage-deflate. */
export function sendWs(ws: { send: (data: string, compress?: boolean) => void }, msg: WsOutboundMessage): void {
  switch (msg.type) {
    case "output":
      ws.send("o" + msg.data, true);
      break;
    case "scrollback":
      ws.send("s" + msg.data, true);
      break;
    default:
      ws.send(JSON.stringify(msg));
  }
}

export function sendAgentsWs(
  ws: { readyState: number; send: (data: string) => void },
  msg: AgentsUiConversationEvent,
): void {
  if (ws.readyState <= 1) {
    ws.send(JSON.stringify(msg));
  }
}

/** The part of a `ServerWebSocket` a socket protocol drives. */
export interface WsClient {
  readonly readyState: number;
  send(data: string, compress?: boolean): void;
  close(code?: number, reason?: string): void;
}

/** One socket kind's handlers, called with its narrowed `ws.data`. */
export interface SocketHandlers<TData> {
  open(ws: WsClient, data: TData): void;
  message(ws: WsClient, data: TData, message: string | Buffer): void | Promise<void>;
  close(data: TData, code: number, reason: string): void | Promise<void>;
}

/** Close a socket whose setup failed. 1011 = Internal Error; Bun caps the reason at 123 bytes. */
export function closeWithInternalError(ws: Pick<WsClient, "close">, message: string): void {
  ws.close(1011, message.slice(0, 123));
}

/** Dispatch each WebSocket event to the handlers of its `ws.data.kind`. */
export function composeWsHandlers(sockets: {
  terminal: SocketHandlers<TerminalWsData>;
  agents: SocketHandlers<AgentsWsData>;
  chat: SocketHandlers<AgentChatWsData>;
}): WsHandlers {
  return {
    open(ws) {
      const { data } = ws;
      switch (data.kind) {
        case "terminal":
          return sockets.terminal.open(ws, data);
        case "agents":
          return sockets.agents.open(ws, data);
        case "chat":
          return sockets.chat.open(ws, data);
      }
    },
    message(ws, message) {
      const { data } = ws;
      switch (data.kind) {
        case "terminal":
          return sockets.terminal.message(ws, data, message);
        case "agents":
          return sockets.agents.message(ws, data, message);
        case "chat":
          return sockets.chat.message(ws, data, message);
      }
    },
    close(ws, code, reason) {
      const { data } = ws;
      switch (data.kind) {
        case "terminal":
          return sockets.terminal.close(data, code, reason);
        case "agents":
          return sockets.agents.close(data, code, reason);
        case "chat":
          return sockets.chat.close(data, code, reason);
      }
    },
  };
}
