import { WorktreeIdParamsSchema } from "@webmux/api-contract";
import type { CodexAppServerNotification } from "../adapters/codex-app-server";
import type { RouteHandler } from "../api-route";
import { parseParams } from "../api-validation";
import type { AgentsUiConversationMessage, AgentsUiWorktreeConversationResponse } from "../domain/agents-ui";
import { log } from "../lib/log";
import {
  agentsWorktreeNotFoundMessage,
  findAgentsWorktree,
  resolveRouteWorktree,
  resolveWorktreeAgentChatSupport,
  withClaudeLiveConversation,
  type ProjectContext,
} from "../project-context";
import { AgentsConversationStreamSession, readAgentsNotificationThreadId } from "../services/agents-ui-stream-service";
import { sendAgentsWs, type AgentsWsData, type SocketHandlers } from "./protocol";

export interface AgentsSocket {
  upgrade: RouteHandler;
  handlers: SocketHandlers<AgentsWsData>;
}

export function createAgentsSocket(ctx: ProjectContext): AgentsSocket {
  const {
    codexAppServerClient,
    worktreeConversationService,
    claudeConversationService,
    claudeConversationStreamService,
  } = ctx;

  async function loadAgentsConversationInitialState(id: string): Promise<
    | {
        ok: true;
        data: AgentsUiWorktreeConversationResponse;
      }
    | {
        ok: false;
        message: string;
      }
  > {
    let worktreeId: string;
    try {
      ({ worktreeId } = await resolveRouteWorktree(ctx, id));
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    const worktree = await findAgentsWorktree(ctx, worktreeId);
    if (!worktree) {
      return {
        ok: false,
        message: agentsWorktreeNotFoundMessage(worktreeId),
      };
    }

    const chatSupport = resolveWorktreeAgentChatSupport(ctx, worktree, "chat");
    if (!chatSupport.ok) {
      return {
        ok: false,
        message: chatSupport.error,
      };
    }

    const result =
      chatSupport.data.provider === "claude"
        ? await claudeConversationService.readWorktreeConversation(worktree)
        : await worktreeConversationService.readWorktreeConversation(worktree);
    return result.ok
      ? { ok: true, data: withClaudeLiveConversation(ctx, result.data) }
      : { ok: false, message: result.error };
  }

  function nextConversationMessageOrder(messages: AgentsUiConversationMessage[]): number {
    return messages.reduce((order, message) => Math.max(order, message.order + 1), 0);
  }

  async function openAgentsSocket(
    ws: { readyState: number; send: (data: string) => void; close: (code?: number, reason?: string) => void },
    data: AgentsWsData,
  ): Promise<void> {
    let bufferingNotifications = true;
    let socketClosed = false;
    let streamSession: AgentsConversationStreamSession | null = null;
    const bufferedNotifications: CodexAppServerNotification[] = [];
    let unsubscribeClaudeStream: (() => void) | null = null;
    const unsubscribeNotifications = codexAppServerClient.onNotification((notification) => {
      if (bufferingNotifications || !streamSession) {
        bufferedNotifications.push(notification);
        return;
      }

      const notificationThreadId = readAgentsNotificationThreadId(notification);
      if (!notificationThreadId || notificationThreadId !== data.conversationId) return;
      streamSession.handleNotification(notification);
      data.conversationId = streamSession.currentConversationId();
    });
    data.unsubscribe = () => {
      socketClosed = true;
      streamSession?.close();
      unsubscribeNotifications();
      unsubscribeClaudeStream?.();
    };

    const initialState = await loadAgentsConversationInitialState(data.worktreeId);
    if (socketClosed) return;
    if (!initialState.ok) {
      unsubscribeNotifications();
      sendAgentsWs(ws, { type: "error", message: initialState.message });
      ws.close(1011, initialState.message.slice(0, 123));
      return;
    }

    streamSession = new AgentsConversationStreamSession({
      conversationId: initialState.data.conversation.conversationId,
      nextOrder: nextConversationMessageOrder(initialState.data.conversation.messages),
      send: (event) => sendAgentsWs(ws, event),
    });
    data.conversationId = streamSession.currentConversationId();
    if (initialState.data.conversation.provider === "claudeCode") {
      unsubscribeNotifications();
      unsubscribeClaudeStream = claudeConversationStreamService.subscribe(
        initialState.data.conversation.conversationId,
        streamSession,
      );
      return;
    }

    if (initialState.data.conversation.provider !== "codexAppServer") {
      unsubscribeNotifications();
      data.unsubscribe = null;
      return;
    }

    bufferingNotifications = false;

    for (const notification of bufferedNotifications) {
      streamSession.handleNotification(notification);
      data.conversationId = streamSession.currentConversationId();
    }
  }

  return {
    upgrade: (req, server) => {
      const parsed = parseParams(req.params, WorktreeIdParamsSchema);
      if (!parsed.ok) return parsed.response;
      const worktreeId = parsed.data.id;
      return server.upgrade(req, {
        data: { kind: "agents", prefix: ctx.prefix, worktreeId, conversationId: null, unsubscribe: null },
      })
        ? undefined
        : new Response("WebSocket upgrade failed", { status: 400 });
    },

    handlers: {
      open(ws, data) {
        log.debug(`[ws:agents] open worktreeId=${data.worktreeId}`);
        void openAgentsSocket(ws, data);
      },

      message(_ws, data) {
        log.debug(`[ws:agents] ignoring inbound message worktreeId=${data.worktreeId}`);
      },

      close(data, code, reason) {
        log.debug(`[ws:agents] close worktreeId=${data.worktreeId} code=${code} reason=${reason}`);
        data.unsubscribe?.();
        data.unsubscribe = null;
      },
    },
  };
}
