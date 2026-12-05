import { AgentsSendMessageRequestSchema, projectApiPaths } from "@webmux/api-contract";
import { interruptPrompt, sendPrompt } from "../adapters/terminal";
import { worktreeRoute, type ProjectRoutes } from "../api-route";
import { parseJsonBody } from "../api-validation";
import { resultResponse } from "../lib/http";
import {
  findAgentsWorktree,
  loadWorktreeConversation,
  resolveRouteWorktree,
  resolveTerminalWorktree,
  resolveWorktreeAgentChatSupport,
  type ProjectContext,
} from "../project-context";
import { AgentMessageService } from "../services/agent-message-service";
import { disarmOneshotIfArmed } from "../services/oneshot-watcher-service";

export function createAgentsRoutes(ctx: ProjectContext): ProjectRoutes {
  const agentMessages = new AgentMessageService({
    config: ctx.config,
    git: ctx.git,
    projectRuntime: ctx.projectRuntime,
    codexConversations: ctx.worktreeConversationService,
    claudeConversations: ctx.claudeConversationService,
    claudeStream: ctx.claudeConversationStreamService,
    terminal: {
      resolveTarget: async (worktreeId) => (await resolveTerminalWorktree(ctx, worktreeId)).attachTarget,
      sendPrompt: (worktreeId, target, text, submitDelayMs) =>
        sendPrompt(worktreeId, target, text, 0, undefined, submitDelayMs),
      interrupt: (target) => interruptPrompt(target, 0),
    },
    findWorktree: (worktreeId) => findAgentsWorktree(ctx, worktreeId),
    resolveChatSupport: (worktree, action) => resolveWorktreeAgentChatSupport(ctx, worktree, action),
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
