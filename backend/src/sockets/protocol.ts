import type { ServerWebSocket } from "bun";
import type { AgentsUiConversationEvent } from "../domain/agents-ui";
import { isRecord, isStringArray } from "../lib/type-guards";
import type { TerminalSize } from "../services/terminal-resize-plan";

// --- WebSocket protocol data ---
export interface TerminalWsData {
  kind: "terminal";
  prefix: string;
  worktreeId: string;
  attachId: string | null;
  attached: boolean;
  /** Latest size a client reported while its attach was still resolving. */
  pendingSize: TerminalSize | null;
}

export interface AgentsWsData {
  kind: "agents";
  prefix: string;
  worktreeId: string;
  conversationId: string | null;
  unsubscribe: (() => void) | null;
}

export type WsData = TerminalWsData | AgentsWsData;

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
    const msg: unknown = JSON.parse(str);
    if (!isRecord(msg)) return null;
    const m = msg;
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
