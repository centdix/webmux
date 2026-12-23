import type { AgentChatEvent, AgentChatSnapshot } from "@webmux/api-contract";
import type { RouteHandler } from "../api-route";
import { log } from "../lib/log";
import type { AgentChatListener } from "../services/acp-session-service";
import { closeWithInternalError, type AgentChatWsData, type SocketHandlers, type WsClient } from "./protocol";
import { worktreeSocketUpgrade } from "./upgrade";

export interface AgentChatSocketDeps {
  prefix: string;
  /** The worktree id behind the route's `:id`; fails when the worktree does not chat over ACP. */
  resolve(id: string): Promise<{ ok: true; data: string } | { ok: false; error: string }>;
  /** Start the worktree's ACP session if needed. */
  attach(worktreeId: string): Promise<unknown>;
  snapshot(worktreeId: string): AgentChatSnapshot | null;
  subscribe(worktreeId: string, listener: AgentChatListener): () => void;
}

export interface AgentChatSocket {
  upgrade: RouteHandler;
  handlers: SocketHandlers<AgentChatWsData>;
}

function send(ws: WsClient, event: AgentChatEvent): void {
  if (ws.readyState <= 1) ws.send(JSON.stringify(event));
}

/** `/ws/agents/worktrees/:id/chat`: a `snapshot` first, then every change of the worktree's ACP chat. A chat the
 *  server still holds shows at once, and its adapter starts meanwhile (another `snapshot` follows if it reloads the
 *  session instead of resuming it). */
export function createAgentChatSocket(deps: AgentChatSocketDeps): AgentChatSocket {
  async function open(ws: WsClient, data: AgentChatWsData): Promise<void> {
    // Subscribe before attaching so nothing is missed, but forward only once a snapshot is out:
    // events before it are already part of it.
    let closed = false;
    data.unsubscribe = () => {
      closed = true;
    };
    const resolved = await deps.resolve(data.worktreeId);
    if (closed) return;
    if (!resolved.ok) {
      data.unsubscribe = null;
      closeWithInternalError(ws, resolved.error);
      return;
    }
    const worktreeId = resolved.data;
    let ready = false;
    const unsubscribe = deps.subscribe(worktreeId, (event) => {
      if (ready) send(ws, event);
    });
    data.unsubscribe = () => {
      closed = true;
      unsubscribe();
    };

    const held = deps.snapshot(worktreeId);
    if (held && held.items.length > 0) {
      send(ws, { type: "snapshot", snapshot: held });
      ready = true;
    }

    await deps.attach(worktreeId);
    if (closed) return;
    const snapshot = deps.snapshot(worktreeId);
    if (!snapshot) {
      data.unsubscribe();
      data.unsubscribe = null;
      closeWithInternalError(ws, "The chat is not available");
      return;
    }
    if (!ready) {
      send(ws, { type: "snapshot", snapshot });
      ready = true;
    }
  }

  return {
    upgrade: worktreeSocketUpgrade((worktreeId) => ({
      kind: "chat",
      prefix: deps.prefix,
      worktreeId,
      unsubscribe: null,
    })),

    handlers: {
      open(ws, data): void {
        log.debug(`[ws:chat] open worktreeId=${data.worktreeId}`);
        void open(ws, data);
      },

      message(_ws, data): void {
        log.debug(`[ws:chat] ignoring inbound message worktreeId=${data.worktreeId}`);
      },

      close(data, code, reason): void {
        log.debug(`[ws:chat] close worktreeId=${data.worktreeId} code=${code} reason=${reason}`);
        data.unsubscribe?.();
        data.unsubscribe = null;
      },
    },
  };
}
