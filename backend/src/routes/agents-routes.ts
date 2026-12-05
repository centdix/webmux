import { randomUUID } from "node:crypto";
import { AgentsSendMessageRequestSchema, projectApiPaths } from "@webmux/api-contract";
import { interruptPrompt, sendPrompt as sendTerminalPrompt, type TerminalAttachTarget } from "../adapters/terminal";
import { readWorktreeMeta, writeWorktreeMeta } from "../adapters/fs";
import { worktreeRoute, type ProjectRoutes } from "../api-route";
import { parseJsonBody, type RouteStep } from "../api-validation";
import type { WorktreeSnapshot } from "../domain/model";
import { errorResponse, jsonResponse } from "../lib/http";
import {
  agentsWorktreeNotFoundMessage,
  findAgentsWorktree,
  loadWorktreeConversation,
  resolveRouteWorktree,
  resolveTerminalWorktree,
  resolveWorktreeAgentChatSupport,
  type ProjectContext,
} from "../project-context";
import type { AgentChatSupport } from "../services/agent-chat-service";
import { classifyAgentsTerminalWorktreeError } from "../services/agents-ui-action-service";
import { isPendingClaudeConversationId } from "../services/claude-conversation-service";
import {
  buildClaudeStreamingLaunchContext,
  type ClaudeStreamingLaunchContext,
} from "../services/claude-streaming-launch-service";
import { disarmOneshotIfArmed } from "../services/oneshot-watcher-service";

function isBusyAgentStatus(status: string): boolean {
  return status === "starting" || status === "running";
}

export function createAgentsRoutes(ctx: ProjectContext): ProjectRoutes {
  const {
    config,
    git,
    projectRuntime,
    worktreeConversationService,
    claudeConversationService,
    claudeConversationStreamService: claudeStream,
  } = ctx;

  async function resolveAgentsTerminalWorktree(
    worktreeId: string,
  ): Promise<RouteStep<{ worktreeId: string; attachTarget: TerminalAttachTarget }>> {
    try {
      return { ok: true, data: await resolveTerminalWorktree(ctx, worktreeId) };
    } catch (error) {
      const classified = classifyAgentsTerminalWorktreeError(error);
      if (!classified) throw error;
      return { ok: false, response: errorResponse(classified.error, classified.status) };
    }
  }

  /** The worktree a send or interrupt targets: it must be open in the dashboard and run an agent that supports `action`. */
  async function resolveOpenAgentsWorktree(
    worktreeId: string,
    action: "chat" | "interrupt",
    notOpenMessage: string,
  ): Promise<RouteStep<{ worktree: WorktreeSnapshot; chatSupport: AgentChatSupport }>> {
    const worktree = await findAgentsWorktree(ctx, worktreeId);
    if (!worktree) return { ok: false, response: errorResponse(agentsWorktreeNotFoundMessage(worktreeId), 404) };
    if (!worktree.mux) return { ok: false, response: errorResponse(notOpenMessage, 409) };

    const chatSupport = resolveWorktreeAgentChatSupport(ctx, worktree, action);
    if (!chatSupport.ok) return { ok: false, response: errorResponse(chatSupport.error, chatSupport.status) };
    return { ok: true, data: { worktree, chatSupport: chatSupport.data } };
  }

  async function markAgentTerminalStale(worktree: WorktreeSnapshot): Promise<void> {
    const gitDir = await git.resolveWorktreeGitDir(worktree.path);
    const meta = await readWorktreeMeta(gitDir);
    if (!meta) return;

    await writeWorktreeMeta(gitDir, {
      ...meta,
      agentTerminalStale: true,
    });
    if (projectRuntime.getWorktree(meta.worktreeId)) {
      projectRuntime.setAgentTerminalStale(meta.worktreeId, true);
    }
  }

  /** Drive the worktree agent lifecycle from the backend-owned `claude -p` web
   *  chat run. The hook-based lifecycle (UserPromptSubmit/Stop) is best-effort and
   *  can be lost or reordered, leaving the worktree stuck "running" so the busy
   *  gate blocks the next web message even though nothing is running. The owned
   *  run's start/settle is authoritative, so we set it directly. */
  function setWorktreeAgentLifecycle(worktree: WorktreeSnapshot, lifecycle: "running" | "stopped"): void {
    if (!projectRuntime.getWorktree(worktree.id)) return;
    projectRuntime.applyEvent({
      type: "agent_status_changed",
      worktreeId: worktree.id,
      lifecycle,
    });
  }

  async function resolveClaudeStreamingLaunchContext(
    worktree: WorktreeSnapshot,
  ): Promise<RouteStep<ClaudeStreamingLaunchContext | null>> {
    const gitDir = await git.resolveWorktreeGitDir(worktree.path);
    const meta = await readWorktreeMeta(gitDir);
    if (!meta) return { ok: false, response: errorResponse("Worktree metadata is missing", 409) };

    const profile = config.profiles[meta.profile];
    if (!profile) {
      return { ok: false, response: errorResponse(`Profile is missing for Claude web chat: ${meta.profile}`, 409) };
    }

    return {
      ok: true,
      data: await buildClaudeStreamingLaunchContext({ meta, profile, worktreePath: worktree.path }),
    };
  }

  /** Send through an owned `claude -p` run; null when the profile does not stream, so the caller falls back to tmux. */
  async function sendClaudeStreamingMessage(input: {
    worktree: WorktreeSnapshot;
    text: string;
    conversationId: string;
  }): Promise<Response | null> {
    const launchContext = await resolveClaudeStreamingLaunchContext(input.worktree);
    if (!launchContext.ok) return launchContext.response;
    if (!launchContext.data) return null;

    if (isBusyAgentStatus(input.worktree.status)) {
      return errorResponse(
        "Claude is already running in the terminal. Wait for it to finish before sending a web chat message.",
        409,
      );
    }

    const hasExistingSession = !isPendingClaudeConversationId(input.conversationId);
    const sessionId = hasExistingSession ? input.conversationId : randomUUID();
    if (!hasExistingSession) {
      const saved = await claudeConversationService.setWorktreeConversationSession(input.worktree, sessionId);
      if (!saved.ok) {
        return errorResponse(saved.error, saved.status);
      }
    }

    // TODO: a tool-call-ending turn can still re-stick "running" if the subprocess's async PostToolUse hook lands after this onRunSettled; fully fix by suppressing status hooks for owned runs.
    const turnId = `claude-turn:${randomUUID()}`;
    const started = claudeStream.startRun({
      conversationId: sessionId,
      turnId,
      cwd: input.worktree.path,
      prompt: input.text,
      env: launchContext.data.env,
      permissionMode: launchContext.data.permissionMode,
      ...(hasExistingSession ? { resumeSessionId: sessionId } : { sessionId }),
      ...(!hasExistingSession && launchContext.data.systemPrompt
        ? { systemPrompt: launchContext.data.systemPrompt }
        : {}),
      onRunSettled: () => setWorktreeAgentLifecycle(input.worktree, "stopped"),
    });
    if (!started.ok) {
      return errorResponse(started.error, 409);
    }

    setWorktreeAgentLifecycle(input.worktree, "running");
    await markAgentTerminalStale(input.worktree);
    return jsonResponse({
      conversationId: sessionId,
      turnId,
      running: true,
      streaming: true,
    });
  }

  function conversationRoute(mode: "attach" | "read"): (id: string) => Promise<Response> {
    return async (id) => {
      const { worktreeId } = await resolveRouteWorktree(ctx, id);
      const result = await loadWorktreeConversation(ctx, worktreeId, mode);
      return result.ok ? jsonResponse(result.data) : errorResponse(result.error, result.status);
    };
  }

  async function apiSendAgentsWorktreeMessage(id: string, req: Request): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    await disarmOneshotIfArmed(ctx, worktreeId, "agents-send-message");
    const parsed = await parseJsonBody(req, AgentsSendMessageRequestSchema);
    if (!parsed.ok) return parsed.response;
    const { text } = parsed.data;

    const target = await resolveOpenAgentsWorktree(
      worktreeId,
      "chat",
      "Open this worktree in the main dashboard before sending messages here",
    );
    if (!target.ok) return target.response;
    const { worktree, chatSupport } = target.data;

    if (chatSupport.provider === "codex") {
      const sendResult = await worktreeConversationService.sendWorktreeConversationMessage(worktree, text);
      if (!sendResult.ok) {
        return errorResponse(sendResult.error, sendResult.status);
      }
      await markAgentTerminalStale(worktree);
      return jsonResponse(sendResult.data);
    }

    const conversationResult = await claudeConversationService.readWorktreeConversation(worktree);
    if (!conversationResult.ok) {
      return errorResponse(conversationResult.error, conversationResult.status);
    }
    const { conversationId } = conversationResult.data.conversation;

    const streamingResponse = await sendClaudeStreamingMessage({ worktree, text, conversationId });
    if (streamingResponse) return streamingResponse;

    const terminalWorktree = await resolveAgentsTerminalWorktree(worktreeId);
    if (!terminalWorktree.ok) return terminalWorktree.response;
    const sendResult = await sendTerminalPrompt(
      terminalWorktree.data.worktreeId,
      terminalWorktree.data.attachTarget,
      text,
      0,
      undefined,
      chatSupport.submitDelayMs,
    );
    if (!sendResult.ok) {
      return errorResponse(sendResult.error, 503);
    }

    // tmux send has no real turn id yet; history replaces this optimistic placeholder on refresh.
    return jsonResponse({
      conversationId,
      turnId: `tmux:${randomUUID()}`,
      running: true,
      streaming: false,
    });
  }

  async function apiInterruptAgentsWorktree(id: string): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    await disarmOneshotIfArmed(ctx, worktreeId, "agents-interrupt");
    const target = await resolveOpenAgentsWorktree(
      worktreeId,
      "interrupt",
      "Open this worktree in the main dashboard before interrupting it here",
    );
    if (!target.ok) return target.response;
    const { worktree, chatSupport } = target.data;

    if (chatSupport.provider === "codex") {
      const interruptResult = await worktreeConversationService.interruptWorktreeConversation(worktree);
      if (!interruptResult.ok) {
        return errorResponse(interruptResult.error, interruptResult.status);
      }
      await markAgentTerminalStale(worktree);
      return jsonResponse(interruptResult.data);
    }

    const conversationResult = await claudeConversationService.readWorktreeConversation(worktree);
    if (!conversationResult.ok) {
      return errorResponse(conversationResult.error, conversationResult.status);
    }
    const { conversationId, activeTurnId } = conversationResult.data.conversation;
    const activeClaudeInterrupt = claudeStream.interrupt(conversationId);
    if (activeClaudeInterrupt.ok) {
      await markAgentTerminalStale(worktree);
      return jsonResponse({
        conversationId,
        turnId: activeClaudeInterrupt.turnId,
        interrupted: true,
        streaming: true,
      });
    }

    const terminalWorktree = await resolveAgentsTerminalWorktree(worktreeId);
    if (!terminalWorktree.ok) return terminalWorktree.response;
    const interruptResult = await interruptPrompt(terminalWorktree.data.attachTarget, 0);
    if (!interruptResult.ok) {
      return errorResponse(interruptResult.error, 503);
    }

    return jsonResponse({
      conversationId,
      turnId: activeTurnId ?? `tmux:${randomUUID()}`,
      interrupted: true,
      streaming: false,
    });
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
