import type { CodexAppServerClient, CodexAppServerNotification } from "../adapters/codex-app-server";
import type { RouteHandler } from "../api-route";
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
import { AgentsConversationStreamSession } from "../services/agents-ui-stream-service";
import type { ClaudeConversationStreamService } from "../services/claude-conversation-stream-service";
import {
  closeWithInternalError,
  sendAgentsWs,
  type AgentsWsData,
  type SocketHandlers,
  type WsClient,
} from "./protocol";
import { worktreeSocketUpgrade } from "./upgrade";

export type AgentsConversationLoadResult =
  { ok: true; data: AgentsUiWorktreeConversationResponse } | { ok: false; message: string };

export interface AgentsSocketDeps {
  prefix: string;
  loadConversation(worktreeId: string): Promise<AgentsConversationLoadResult>;
  codexNotifications: Pick<CodexAppServerClient, "onNotification">;
  claudeStream: Pick<ClaudeConversationStreamService, "subscribe">;
}

export interface AgentsSocket {
  upgrade: RouteHandler;
  handlers: SocketHandlers<AgentsWsData>;
}

/** The worktree's conversation as the agents socket starts it: history plus any live Claude turn. */
export async function loadAgentsConversation(ctx: ProjectContext, id: string): Promise<AgentsConversationLoadResult> {
  let worktreeId: string;
  try {
    ({ worktreeId } = await resolveRouteWorktree(ctx, id));
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  const worktree = await findAgentsWorktree(ctx, worktreeId);
  if (!worktree) return { ok: false, message: agentsWorktreeNotFoundMessage(worktreeId) };

  const chatSupport = resolveWorktreeAgentChatSupport(ctx, worktree, "chat");
  if (!chatSupport.ok) return { ok: false, message: chatSupport.error };

  const result =
    chatSupport.data.provider === "claude"
      ? await ctx.claudeConversationService.readWorktreeConversation(worktree)
      : await ctx.worktreeConversationService.readWorktreeConversation(worktree);
  return result.ok
    ? { ok: true, data: withClaudeLiveConversation(ctx, result.data) }
    : { ok: false, message: result.error };
}

function nextConversationMessageOrder(messages: AgentsUiConversationMessage[]): number {
  return messages.reduce((order, message) => Math.max(order, message.order + 1), 0);
}

export function createAgentsSocket(deps: AgentsSocketDeps): AgentsSocket {
  async function open(ws: WsClient, data: AgentsWsData): Promise<void> {
    // Codex notifications are buffered from the start, so none sent while the history loads is lost.
    const buffered: CodexAppServerNotification[] = [];
    let session: AgentsConversationStreamSession | null = null;
    const stopCodex = deps.codexNotifications.onNotification((notification) => {
      if (session) session.handleNotification(notification);
      else buffered.push(notification);
    });
    let closed = false;
    data.unsubscribe = () => {
      closed = true;
      stopCodex();
    };

    const initialState = await deps.loadConversation(data.worktreeId);
    if (closed) return;
    if (!initialState.ok) {
      stopCodex();
      data.unsubscribe = null;
      sendAgentsWs(ws, { type: "error", message: initialState.message });
      closeWithInternalError(ws, initialState.message);
      return;
    }

    const { conversation } = initialState.data;
    const streamSession = new AgentsConversationStreamSession({
      conversationId: conversation.conversationId,
      nextOrder: nextConversationMessageOrder(conversation.messages),
      send: (event) => sendAgentsWs(ws, event),
    });

    if (conversation.provider === "claudeCode") {
      stopCodex();
      const stopClaude = deps.claudeStream.subscribe(conversation.conversationId, streamSession);
      data.unsubscribe = () => {
        streamSession.close();
        stopClaude();
      };
      return;
    }

    for (const notification of buffered) streamSession.handleNotification(notification);
    buffered.length = 0;
    session = streamSession;
    data.unsubscribe = () => {
      streamSession.close();
      stopCodex();
    };
  }

  return {
    upgrade: worktreeSocketUpgrade((worktreeId) => ({
      kind: "agents",
      prefix: deps.prefix,
      worktreeId,
      unsubscribe: null,
    })),

    handlers: {
      open(ws, data): void {
        log.debug(`[ws:agents] open worktreeId=${data.worktreeId}`);
        void open(ws, data);
      },

      message(_ws, data): void {
        log.debug(`[ws:agents] ignoring inbound message worktreeId=${data.worktreeId}`);
      },

      close(data, code, reason): void {
        log.debug(`[ws:agents] close worktreeId=${data.worktreeId} code=${code} reason=${reason}`);
        data.unsubscribe?.();
        data.unsubscribe = null;
      },
    },
  };
}
