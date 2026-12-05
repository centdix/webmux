import { AgentsSendMessageRequestSchema, projectApiPaths } from "@webmux/api-contract";
import { interruptPrompt, sendPrompt } from "../adapters/terminal";
import { worktreeRoute, type ProjectRoutes } from "../api-route";
import { parseJsonBody } from "../api-validation";
import { errorResponse, jsonResponse } from "../lib/http";
import {
  findAgentsWorktree,
  loadWorktreeConversation,
  resolveRouteWorktree,
  resolveTerminalWorktree,
  resolveWorktreeAgentChatSupport,
  type ProjectContext,
} from "../project-context";
import { AgentMessageService } from "../services/agent-message-service";
import type { WorktreeConversationResult } from "../services/worktree-conversation-result";
import { disarmOneshotIfArmed } from "../services/oneshot-watcher-service";

function resultResponse<T>(result: WorktreeConversationResult<T>): Response {
  return result.ok ? jsonResponse(result.data) : errorResponse(result.error, result.status);
}

export function createAgentsRoutes(ctx: ProjectContext): ProjectRoutes {
  const agentMessages = new AgentMessageService({
    config: ctx.config,
    git: ctx.git,
    projectRuntime: ctx.projectRuntime,
    codexConversations: ctx.worktreeConversationService,
    claudeConversations: ctx.claudeConversationService,
    claudeStream: ctx.claudeConversationStreamService,
    terminal: { sendPrompt, interruptPrompt },
    findWorktree: (worktreeId) => findAgentsWorktree(ctx, worktreeId),
    resolveChatSupport: (worktree, action) => resolveWorktreeAgentChatSupport(ctx, worktree, action),
    resolveTerminalWorktree: (worktreeId) => resolveTerminalWorktree(ctx, worktreeId),
  });

  function conversationRoute(mode: "attach" | "read"): (id: string) => Promise<Response> {
    return async (id) => {
      const { worktreeId } = await resolveRouteWorktree(ctx, id);
      return resultResponse(await loadWorktreeConversation(ctx, worktreeId, mode));
    };
  }

  async function apiSendAgentsWorktreeMessage(id: string, req: Request): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    await disarmOneshotIfArmed(ctx, worktreeId, "agents-send-message");
    const parsed = await parseJsonBody(req, AgentsSendMessageRequestSchema);
    if (!parsed.ok) return parsed.response;
    return resultResponse(await agentMessages.sendMessage(worktreeId, parsed.data.text));
  }

  async function apiInterruptAgentsWorktree(id: string): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    await disarmOneshotIfArmed(ctx, worktreeId, "agents-interrupt");
    return resultResponse(await agentMessages.interrupt(worktreeId));
  }

  return {
    [projectApiPaths.attachAgentsWorktreeConversation]: {
      POST: worktreeRoute("POST", projectApiPaths.attachAgentsWorktreeConversation, conversationRoute("attach")),
    },

    [projectApiPaths.fetchAgentsWorktreeConversationHistory]: {
      GET: worktreeRoute("GET", projectApiPaths.fetchAgentsWorktreeConversationHistory, conversationRoute("read")),
    },

    [projectApiPaths.sendAgentsWorktreeConversationMessage]: {
      POST: worktreeRoute("POST", projectApiPaths.sendAgentsWorktreeConversationMessage, apiSendAgentsWorktreeMessage),
    },

    [projectApiPaths.interruptAgentsWorktreeConversation]: {
      POST: worktreeRoute("POST", projectApiPaths.interruptAgentsWorktreeConversation, apiInterruptAgentsWorktree),
    },
  };
}
