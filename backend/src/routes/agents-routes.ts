import {
  AgentChatEditQueuedRequestSchema,
  AgentChatElicitationAnswerRequestSchema,
  AgentChatHistoryQuerySchema,
  AgentChatPermissionAnswerRequestSchema,
  AgentChatQueuedParamsSchema,
  AgentChatRequestParamsSchema,
  AgentChatResumeRequestSchema,
  AgentChatSendRequestSchema,
  AgentChatSetConfigRequestSchema,
  AgentChatSubagentParamsSchema,
  AgentChatSubagentQuerySchema,
  AgentsSendMessageRequestSchema,
  projectApiPaths,
} from "@webmux/api-contract";
import { interruptPrompt, sendPrompt } from "../adapters/terminal";
import { paramsRoute, worktreeRoute, type ProjectRoutes } from "../api-route";
import { parseJsonBody, parseQuery } from "../api-validation";
import { resultResponse } from "../lib/http";
import {
  findAgentsWorktree,
  loadWorktreeConversation,
  resolveAcpRouteWorktree,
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

  /** Run `fn` for a worktree whose chat runs over ACP; 409 for any other. */
  async function withAcpWorktree(id: string, fn: (worktreeId: string) => Promise<Response>): Promise<Response> {
    const resolved = await resolveAcpRouteWorktree(ctx, id);
    return resolved.ok ? await fn(resolved.data) : resultResponse(resolved);
  }

  const { acpSessions } = ctx;
  const chatRoutes: ProjectRoutes = {
    [projectApiPaths.attachAgentChat]: {
      POST: worktreeRoute("POST", projectApiPaths.attachAgentChat, (id) =>
        withAcpWorktree(id, async (worktreeId) => resultResponse(await acpSessions.attach(worktreeId))),
      ),
    },
    [projectApiPaths.fetchAgentChatHistory]: {
      GET: worktreeRoute("GET", projectApiPaths.fetchAgentChatHistory, (id, req) =>
        withAcpWorktree(id, async (worktreeId) => {
          const query = parseQuery(req, AgentChatHistoryQuerySchema);
          if (!query.ok) return query.response;
          return resultResponse(acpSessions.history(worktreeId, query.data.before, query.data.limit));
        }),
      ),
    },
    [projectApiPaths.fetchAgentChatSubagent]: {
      GET: paramsRoute(
        "GET",
        projectApiPaths.fetchAgentChatSubagent,
        AgentChatSubagentParamsSchema,
        ({ id, toolCallId }, req) =>
          withAcpWorktree(id, async (worktreeId) => {
            const query = parseQuery(req, AgentChatSubagentQuerySchema);
            if (!query.ok) return query.response;
            return resultResponse(acpSessions.subagent(worktreeId, toolCallId, query.data.limit));
          }),
      ),
    },
    [projectApiPaths.sendAgentChatMessage]: {
      POST: worktreeRoute("POST", projectApiPaths.sendAgentChatMessage, (id, req) =>
        withAcpWorktree(id, async (worktreeId) => {
          await disarmOneshotIfArmed(ctx, worktreeId, "agents-send-message");
          const parsed = await parseJsonBody(req, AgentChatSendRequestSchema);
          if (!parsed.ok) return parsed.response;
          return resultResponse(await acpSessions.send(worktreeId, parsed.data.text, parsed.data.mode));
        }),
      ),
    },
    [projectApiPaths.agentChatQueuedMessage]: {
      PATCH: paramsRoute(
        "PATCH",
        projectApiPaths.agentChatQueuedMessage,
        AgentChatQueuedParamsSchema,
        ({ id, queuedId }, req) =>
          withAcpWorktree(id, async (worktreeId) => {
            const parsed = await parseJsonBody(req, AgentChatEditQueuedRequestSchema);
            if (!parsed.ok) return parsed.response;
            return resultResponse(acpSessions.editQueued(worktreeId, queuedId, parsed.data.text), () => ({ ok: true }));
          }),
      ),
      DELETE: paramsRoute(
        "DELETE",
        projectApiPaths.agentChatQueuedMessage,
        AgentChatQueuedParamsSchema,
        ({ id, queuedId }) =>
          withAcpWorktree(id, async (worktreeId) =>
            resultResponse(acpSessions.cancelQueued(worktreeId, queuedId), () => ({ ok: true })),
          ),
      ),
    },
    [projectApiPaths.sendAgentChatQueuedMessage]: {
      POST: paramsRoute(
        "POST",
        projectApiPaths.sendAgentChatQueuedMessage,
        AgentChatQueuedParamsSchema,
        ({ id, queuedId }) =>
          withAcpWorktree(id, async (worktreeId) => {
            await disarmOneshotIfArmed(ctx, worktreeId, "agents-send-message");
            return resultResponse(await acpSessions.sendQueuedNow(worktreeId, queuedId));
          }),
      ),
    },
    [projectApiPaths.cancelAgentChatTurn]: {
      POST: worktreeRoute("POST", projectApiPaths.cancelAgentChatTurn, (id) =>
        withAcpWorktree(id, async (worktreeId) => {
          await disarmOneshotIfArmed(ctx, worktreeId, "agents-interrupt");
          return resultResponse(await acpSessions.cancel(worktreeId));
        }),
      ),
    },
    [projectApiPaths.answerAgentChatPermission]: {
      POST: paramsRoute(
        "POST",
        projectApiPaths.answerAgentChatPermission,
        AgentChatRequestParamsSchema,
        ({ id, requestId }, req) =>
          withAcpWorktree(id, async (worktreeId) => {
            const parsed = await parseJsonBody(req, AgentChatPermissionAnswerRequestSchema);
            if (!parsed.ok) return parsed.response;
            return resultResponse(acpSessions.answerPermission(worktreeId, requestId, parsed.data.optionId), () => ({
              ok: true,
            }));
          }),
      ),
    },
    [projectApiPaths.answerAgentChatElicitation]: {
      POST: paramsRoute(
        "POST",
        projectApiPaths.answerAgentChatElicitation,
        AgentChatRequestParamsSchema,
        ({ id, requestId }, req) =>
          withAcpWorktree(id, async (worktreeId) => {
            const parsed = await parseJsonBody(req, AgentChatElicitationAnswerRequestSchema);
            if (!parsed.ok) return parsed.response;
            return resultResponse(acpSessions.answerElicitation(worktreeId, requestId, parsed.data), () => ({
              ok: true,
            }));
          }),
      ),
    },
    [projectApiPaths.setAgentChatConfigOption]: {
      POST: worktreeRoute("POST", projectApiPaths.setAgentChatConfigOption, (id, req) =>
        withAcpWorktree(id, async (worktreeId) => {
          const parsed = await parseJsonBody(req, AgentChatSetConfigRequestSchema);
          if (!parsed.ok) return parsed.response;
          return resultResponse(await acpSessions.setConfigOption(worktreeId, parsed.data.configId, parsed.data.value));
        }),
      ),
    },
    [projectApiPaths.newAgentChatSession]: {
      POST: worktreeRoute("POST", projectApiPaths.newAgentChatSession, (id) =>
        withAcpWorktree(id, async (worktreeId) => resultResponse(await acpSessions.newSession(worktreeId))),
      ),
    },
    [projectApiPaths.fetchAgentChatSessions]: {
      GET: worktreeRoute("GET", projectApiPaths.fetchAgentChatSessions, (id) =>
        withAcpWorktree(id, async (worktreeId) => resultResponse(await acpSessions.listSessions(worktreeId))),
      ),
    },
    [projectApiPaths.resumeAgentChatSession]: {
      POST: worktreeRoute("POST", projectApiPaths.resumeAgentChatSession, (id, req) =>
        withAcpWorktree(id, async (worktreeId) => {
          const parsed = await parseJsonBody(req, AgentChatResumeRequestSchema);
          if (!parsed.ok) return parsed.response;
          return resultResponse(await acpSessions.resumeSession(worktreeId, parsed.data.sessionId));
        }),
      ),
    },
  };

  return {
    ...chatRoutes,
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
