import type { ServerWebSocket } from "bun";
import { BrowserClientQuerySchema } from "@webmux/api-contract";
import type { RouteHandler } from "../api-route";
import { parseQuery } from "../api-validation";
import { log } from "../lib/log";
import type { BrowserRelay, RelaySocket } from "../services/browser-relay-service";
import type { BrowserWsData, WsData } from "./protocol";
import { upgradeSocket } from "./upgrade";

/** `GET /api/browser/extension`: the browser extension's socket. */
export const upgradeBrowserExtension: RouteHandler = (req, server) =>
  upgradeSocket(req, server, { kind: "browserExtension", connection: null });

/** `GET /api/browser/client`: the socket of one `webmux browser run` script. */
export const upgradeBrowserClient: RouteHandler = (req, server) => {
  const parsed = parseQuery(req, BrowserClientQuerySchema);
  if (!parsed.ok) return parsed.response;
  const { worktreeId, label } = parsed.data;
  return upgradeSocket(req, server, {
    kind: "browserClient",
    worktree: { id: worktreeId, label },
    connection: null,
  });
};

type BrowserServerSocket = Pick<ServerWebSocket<WsData>, "readyState" | "send" | "close" | "terminate">;

function relaySocket(ws: BrowserServerSocket, kind: BrowserWsData["kind"]): RelaySocket {
  return {
    send(data): void {
      if (ws.readyState !== WebSocket.OPEN) return;
      // 0 = dropped, because the peer reads too slowly. A lost message would leave a request hanging.
      if (ws.send(data) !== 0) return;
      log.warn(`[browser] closing a ${kind} socket that reads too slowly`);
      ws.terminate();
    },
    close: (code, reason) => ws.close(code, reason),
  };
}

export interface BrowserSocketHandlers {
  open(ws: BrowserServerSocket, data: BrowserWsData): void;
  message(data: BrowserWsData, message: string | Buffer): void;
  close(data: BrowserWsData): void;
}

export function createBrowserSocketHandlers(relay: BrowserRelay): BrowserSocketHandlers {
  return {
    open(ws, data): void {
      const socket = relaySocket(ws, data.kind);
      data.connection =
        data.kind === "browserExtension" ? relay.connectExtension(socket) : relay.connectClient(socket, data.worktree);
    },
    message(data, message): void {
      data.connection?.message(message);
    },
    close(data): void {
      data.connection?.close();
    },
  };
}
