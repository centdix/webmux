import { randomUUID } from "node:crypto";
import type * as terminalAdapter from "../adapters/terminal";
import type { TerminalAttachTarget } from "../adapters/terminal";
import type { RouteHandler } from "../api-route";
import { log } from "../lib/log";
import {
  closeWithInternalError,
  parseWsMessage,
  sendWs,
  type SocketHandlers,
  type TerminalAttaching,
  type TerminalWsData,
  type WsClient,
} from "./protocol";
import { worktreeSocketUpgrade } from "./upgrade";

/** The terminal adapter calls the socket drives. */
export type TerminalSessions = Pick<
  typeof terminalAdapter,
  | "attach"
  | "detach"
  | "write"
  | "resize"
  | "sendKeys"
  | "selectPane"
  | "getScrollback"
  | "setCallbacks"
  | "clearCallbacks"
>;

export interface TerminalSocketDeps {
  prefix: string;
  terminal: TerminalSessions;
  resolveTerminalWorktree(worktreeId: string): Promise<{ worktreeId: string; attachTarget: TerminalAttachTarget }>;
  /** Called on every keystroke the client types, so it must stay cheap. */
  disarmOneshot(worktreeId: string, reason: string): void;
}

export interface TerminalSocket {
  upgrade: RouteHandler;
  handlers: SocketHandlers<TerminalWsData>;
}

interface AttachRequest {
  cols: number;
  rows: number;
  initialPane?: number;
}

export function createTerminalSocket(deps: TerminalSocketDeps): TerminalSocket {
  const { terminal } = deps;

  async function attach(ws: WsClient, data: TerminalWsData, request: AttachRequest): Promise<void> {
    const { worktreeId } = data;
    const attaching: TerminalAttaching = { phase: "attaching", pendingSize: null };
    data.attach = attaching;
    log.debug(`[ws] first resize (attaching) worktreeId=${worktreeId} cols=${request.cols} rows=${request.rows}`);
    if (request.initialPane !== undefined) {
      log.debug(`[ws] initialPane=${request.initialPane} worktreeId=${worktreeId}`);
    }

    let attachId: string;
    try {
      const terminalWorktree = await deps.resolveTerminalWorktree(worktreeId);
      attachId = `${terminalWorktree.worktreeId}:${randomUUID()}`;
      await terminal.attach(attachId, terminalWorktree.attachTarget, request.cols, request.rows, request.initialPane);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      log.error(`[ws] attach failed worktreeId=${worktreeId}: ${errMsg}`);
      // A client that already left has nothing to be told.
      if (data.attach !== attaching) return;
      data.attach = { phase: "detached" };
      sendWs(ws, { type: "error", message: errMsg });
      closeWithInternalError(ws, errMsg);
      return;
    }

    if (data.attach !== attaching) {
      // The client left while the attach was resolving: its close handler superseded this attach.
      await terminal.detach(attachId);
      return;
    }
    data.attach = { phase: "attached", attachId };
    if (attaching.pendingSize) {
      terminal.resize(attachId, attaching.pendingSize.cols, attaching.pendingSize.rows);
    }
    terminal.setCallbacks(
      attachId,
      (output) => {
        if (ws.readyState <= 1) sendWs(ws, { type: "output", data: output });
      },
      (exitCode) => {
        if (ws.readyState <= 1) sendWs(ws, { type: "exit", exitCode });
      },
    );
    sendWs(ws, { type: "attached" });
    const scrollback = terminal.getScrollback(attachId);
    log.debug(`[ws] attached worktreeId=${worktreeId} attachId=${attachId} scrollback=${scrollback.length} bytes`);
    if (scrollback.length > 0) {
      sendWs(ws, { type: "scrollback", data: scrollback });
    }
  }

  return {
    upgrade: worktreeSocketUpgrade((worktreeId) => ({
      kind: "terminal",
      prefix: deps.prefix,
      worktreeId,
      attach: { phase: "detached" },
    })),

    handlers: {
      open(_ws, data): void {
        log.debug(`[ws] open worktreeId=${data.worktreeId}`);
      },

      async message(ws, data, message): Promise<void> {
        const msg = parseWsMessage(message);
        if (!msg) {
          sendWs(ws, { type: "error", message: "malformed message" });
          return;
        }

        if (msg.type === "resize") {
          // The first resize attaches at the client's size, one that arrives while that attach is
          // still resolving is kept for when it finishes (dropping it would leave tmux at a stale
          // size), and later ones resize the attached session.
          switch (data.attach.phase) {
            case "detached":
              await attach(ws, data, msg);
              return;
            case "attaching":
              data.attach.pendingSize = { cols: msg.cols, rows: msg.rows };
              return;
            case "attached":
              terminal.resize(data.attach.attachId, msg.cols, msg.rows);
              return;
          }
        }

        if (data.attach.phase !== "attached") {
          sendWs(ws, { type: "error", message: "Terminal not attached" });
          return;
        }
        const { attachId } = data.attach;
        const { worktreeId } = data;
        switch (msg.type) {
          case "input":
            deps.disarmOneshot(worktreeId, "terminal-ws-input");
            terminal.write(attachId, msg.data);
            return;
          case "sendKeys":
            deps.disarmOneshot(worktreeId, "terminal-ws-send-keys");
            await terminal.sendKeys(attachId, msg.hexBytes);
            return;
          case "selectPane":
            log.debug(`[ws] selectPane pane=${msg.pane} worktreeId=${worktreeId} attachId=${attachId}`);
            await terminal.selectPane(attachId, msg.pane);
            return;
        }
      },

      async close(data, code, reason): Promise<void> {
        log.debug(`[ws] close code=${code} reason=${reason} phase=${data.attach.phase} worktreeId=${data.worktreeId}`);
        const previous = data.attach;
        // Also supersedes an attach still resolving, which then detaches itself.
        data.attach = { phase: "detached" };
        if (previous.phase !== "attached") return;
        terminal.clearCallbacks(previous.attachId);
        await terminal.detach(previous.attachId);
      },
    },
  };
}
