import { randomUUID } from "node:crypto";
import { WorktreeIdParamsSchema } from "@webmux/api-contract";
import {
  attach,
  clearCallbacks,
  detach,
  getScrollback,
  resize,
  selectPane,
  sendKeys,
  setCallbacks,
  write,
} from "../adapters/terminal";
import type { RouteHandler } from "../api-route";
import { parseParams } from "../api-validation";
import { log } from "../lib/log";
import { resolveTerminalWorktree, type ProjectContext } from "../project-context";
import { disarmOneshotIfArmed } from "../services/oneshot-watcher-service";
import { planTerminalResize } from "../services/terminal-resize-plan";
import { parseWsMessage, sendWs, type SocketHandlers, type TerminalWsData } from "./protocol";

export interface TerminalSocket {
  upgrade: RouteHandler;
  handlers: SocketHandlers<TerminalWsData>;
}

function getAttachedSessionId(
  data: TerminalWsData,
  ws: { readyState: number; send: (data: string) => void },
): string | null {
  if (data.attached && data.attachId) {
    return data.attachId;
  }

  sendWs(ws, { type: "error", message: "Terminal not attached" });
  return null;
}

function makeCallbacks(ws: { send: (data: string) => void; readyState: number }): {
  onData: (data: string) => void;
  onExit: (exitCode: number) => void;
} {
  return {
    onData: (data: string) => {
      if (ws.readyState <= 1) sendWs(ws, { type: "output", data });
    },
    onExit: (exitCode: number) => {
      if (ws.readyState <= 1) sendWs(ws, { type: "exit", exitCode });
    },
  };
}

export function createTerminalSocket(ctx: ProjectContext): TerminalSocket {
  const { projectRuntime } = ctx;

  return {
    upgrade: (req, server) => {
      const parsed = parseParams(req.params, WorktreeIdParamsSchema);
      if (!parsed.ok) return parsed.response;
      const worktreeId = parsed.data.id;
      return server.upgrade(req, {
        data: {
          kind: "terminal",
          prefix: ctx.prefix,
          worktreeId,
          attachId: null,
          attached: false,
          pendingSize: null,
        },
      })
        ? undefined
        : new Response("WebSocket upgrade failed", { status: 400 });
    },

    handlers: {
      open(_ws, data) {
        log.debug(`[ws] open worktreeId=${data.worktreeId}`);
      },

      async message(ws, data, message) {
        const msg = parseWsMessage(message);
        if (!msg) {
          sendWs(ws, { type: "error", message: "malformed message" });
          return;
        }
        const { worktreeId } = data;

        switch (msg.type) {
          case "input": {
            const attachId = getAttachedSessionId(data, ws);
            if (!attachId) return;
            // Cheap path: in-memory check first — disk read + write only when
            // actually armed. Survives a re-arm on the same WS (no stale cache).
            if (projectRuntime.getWorktree(worktreeId)?.oneshot) {
              void disarmOneshotIfArmed(ctx, worktreeId, "terminal-ws-input");
            }
            write(attachId, msg.data);
            break;
          }
          case "sendKeys": {
            const attachId = getAttachedSessionId(data, ws);
            if (!attachId) return;
            if (projectRuntime.getWorktree(worktreeId)?.oneshot) {
              void disarmOneshotIfArmed(ctx, worktreeId, "terminal-ws-send-keys");
            }
            await sendKeys(attachId, msg.hexBytes);
            break;
          }
          case "selectPane":
            {
              const attachId = getAttachedSessionId(data, ws);
              if (!attachId) return;
              log.debug(`[ws] selectPane pane=${msg.pane} worktreeId=${worktreeId} attachId=${attachId}`);
              await selectPane(attachId, msg.pane);
            }
            break;
          case "resize": {
            const plan = planTerminalResize(data);
            if (plan.kind === "defer") {
              data.pendingSize = { cols: msg.cols, rows: msg.rows };
              break;
            }
            if (plan.kind === "resize") {
              await resize(plan.attachId, msg.cols, msg.rows);
              break;
            }
            {
              // First resize = client reporting actual dimensions. Attach now.
              data.attached = true;
              log.debug(`[ws] first resize (attaching) worktreeId=${worktreeId} cols=${msg.cols} rows=${msg.rows}`);
              try {
                if (msg.initialPane !== undefined) {
                  log.debug(`[ws] initialPane=${msg.initialPane} worktreeId=${worktreeId}`);
                }
                const terminalWorktree = await resolveTerminalWorktree(ctx, worktreeId);
                const attachId = `${terminalWorktree.worktreeId}:${randomUUID()}`;
                data.attachId = attachId;
                await attach(attachId, terminalWorktree.attachTarget, msg.cols, msg.rows, msg.initialPane);
                if (ws.readyState > 1) {
                  // The client left while the attach was resolving: its close handler saw no attachId.
                  await detach(attachId);
                  break;
                }
                if (data.pendingSize) {
                  const { cols, rows } = data.pendingSize;
                  data.pendingSize = null;
                  await resize(attachId, cols, rows);
                }
                const { onData, onExit } = makeCallbacks(ws);
                setCallbacks(attachId, onData, onExit);
                sendWs(ws, { type: "attached" });
                const scrollback = getScrollback(attachId);
                log.debug(
                  `[ws] attached worktreeId=${worktreeId} attachId=${attachId} scrollback=${scrollback.length} bytes`,
                );
                if (scrollback.length > 0) {
                  sendWs(ws, { type: "scrollback", data: scrollback });
                }
              } catch (err: unknown) {
                const errMsg = err instanceof Error ? err.message : String(err);
                data.attached = false;
                data.attachId = null;
                log.error(`[ws] attach failed worktreeId=${worktreeId}: ${errMsg}`);
                sendWs(ws, { type: "error", message: errMsg });
                ws.close(1011, errMsg.slice(0, 123)); // 1011 = Internal Error
              }
            }
            break;
          }
        }
      },

      async close(data, code, reason) {
        log.debug(
          `[ws] close code=${code} reason=${reason} attached=${data.attached} worktreeId=${data.worktreeId} attachId=${data.attachId}`,
        );
        if (data.attachId) {
          clearCallbacks(data.attachId);
          await detach(data.attachId);
        }
      },
    },
  };
}
