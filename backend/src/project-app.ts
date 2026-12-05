import { randomUUID } from "node:crypto";
import { AgentsSendMessageRequestSchema, projectApiPaths } from "@webmux/api-contract";
import * as terminalAdapter from "./adapters/terminal";
import { interruptPrompt, sendPrompt as sendTerminalPrompt, type TerminalAttachTarget } from "./adapters/terminal";
import { readWorktreeMeta, writeWorktreeMeta } from "./adapters/fs";
import { jsonResponse, errorResponse } from "./lib/http";
import { mergeRoutes, route, worktreeRoute, type ProjectRoutes } from "./api-route";
import { parseJsonBody } from "./api-validation";
import { disarmOneshotIfArmed } from "./services/oneshot-watcher-service";
import { createProjectBackgroundService } from "./services/project-background-service";
import { classifyAgentsTerminalWorktreeError } from "./services/agents-ui-action-service";
import type { ReconcileOptions } from "./services/reconciliation-service";
import { isPendingClaudeConversationId } from "./services/claude-conversation-service";
import {
  buildClaudeStreamingLaunchContext,
  type ClaudeStreamingLaunchContext,
} from "./services/claude-streaming-launch-service";
import type { ProjectSnapshot, WorktreeSnapshot } from "./domain/model";
import type { WebmuxRuntime } from "./runtime";
import { composeWsHandlers, type WsHandlers } from "./sockets/protocol";
import { createAgentsSocket, loadAgentsConversation } from "./sockets/agents-socket";
import { createTerminalSocket } from "./sockets/terminal-socket";
import { createProjectRoutes } from "./routes/project-routes";
import { createWorktreeRoutes } from "./routes/worktree-routes";
import { createUploadRoutes } from "./routes/upload-routes";
import { createWorktreeResourceRoutes } from "./routes/worktree-resource-routes";
import { createIntegrationRoutes } from "./routes/integration-routes";
import {
  agentsWorktreeNotFoundMessage,
  createProjectContext,
  getWorktreeGitDirs,
  openGuardedWorktree,
  readProjectWorktrees,
  findAgentsWorktree,
  resolveRouteWorktree,
  resolveTerminalWorktree,
  resolveWorktreeAgentChatSupport,
  withClaudeLiveConversation,
  type ProjectAppDeps,
} from "./project-context";

/** Everything a single project exposes: its (unprefixed) route map, WebSocket
 *  handlers, and the light background-loop controls. Built by `createProjectApp`
 *  and bound to exactly one `WebmuxRuntime`. The global server mounts each
 *  route key under `/api/projects/${prefix}` and dispatches WS by `ws.data.prefix`. */
export interface ProjectApp {
  prefix: string;
  routes: ProjectRoutes;
  wsHandlers: WsHandlers;
  readWorktrees(reconcileOptions?: ReconcileOptions): Promise<Pick<ProjectSnapshot, "worktrees" | "pendingCreations">>;
  startLight(): void;
  stopLight(): void;
}

export function createProjectApp(runtime: WebmuxRuntime, instancePrefix: string, deps: ProjectAppDeps): ProjectApp {
  const ctx = createProjectContext(runtime, instancePrefix, deps);
  const background = createProjectBackgroundService({
    ...ctx,
    listWorktreeGitDirs: () => getWorktreeGitDirs(ctx),
    openWorktree: (worktreeId, branch) => openGuardedWorktree(ctx, worktreeId, branch),
  });
  const {
    config,
    git,
    projectRuntime,
    worktreeConversationService,
    claudeConversationService,
    claudeConversationStreamService,
  } = ctx;

  type ParamsRequest = Request & { params: Record<string, string> };

  async function resolveAgentsTerminalWorktree(worktreeId: string): Promise<
    | {
        ok: true;
        data: {
          worktreeId: string;
          attachTarget: TerminalAttachTarget;
        };
      }
    | {
        ok: false;
        response: Response;
      }
  > {
    try {
      return {
        ok: true,
        data: await resolveTerminalWorktree(ctx, worktreeId),
      };
    } catch (error) {
      const classified = classifyAgentsTerminalWorktreeError(error);
      if (!classified) throw error;
      return {
        ok: false,
        response: errorResponse(classified.error, classified.status),
      };
    }
  }

  async function setAgentTerminalStale(worktree: WorktreeSnapshot, stale: boolean): Promise<void> {
    const gitDir = await git.resolveWorktreeGitDir(worktree.path);
    const meta = await readWorktreeMeta(gitDir);
    if (!meta) return;

    await writeWorktreeMeta(gitDir, {
      ...meta,
      agentTerminalStale: stale,
    });
    if (projectRuntime.getWorktree(meta.worktreeId)) {
      projectRuntime.setAgentTerminalStale(meta.worktreeId, stale);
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

  async function resolveClaudeStreamingLaunchContext(worktree: WorktreeSnapshot): Promise<
    | {
        ok: true;
        data: ClaudeStreamingLaunchContext | null;
      }
    | {
        ok: false;
        response: Response;
      }
  > {
    const gitDir = await git.resolveWorktreeGitDir(worktree.path);
    const meta = await readWorktreeMeta(gitDir);
    if (!meta) {
      return {
        ok: false,
        response: errorResponse("Worktree metadata is missing", 409),
      };
    }

    const profile = config.profiles[meta.profile];
    if (!profile) {
      return {
        ok: false,
        response: errorResponse(`Profile is missing for Claude web chat: ${meta.profile}`, 409),
      };
    }

    return {
      ok: true,
      data: await buildClaudeStreamingLaunchContext({
        meta,
        profile,
        worktreePath: worktree.path,
      }),
    };
  }

  function isBusyAgentStatus(status: string): boolean {
    return status === "starting" || status === "running";
  }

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
    const started = claudeConversationStreamService.startRun({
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
    await setAgentTerminalStale(input.worktree, true);
    return jsonResponse({
      conversationId: sessionId,
      turnId,
      running: true,
      streaming: true,
    });
  }

  function agentsWorktreeNotFound(worktreeId: string): Response {
    return errorResponse(agentsWorktreeNotFoundMessage(worktreeId), 404);
  }

  async function apiAttachAgentsWorktree(id: string): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    const worktree = await findAgentsWorktree(ctx, worktreeId);
    if (!worktree) return agentsWorktreeNotFound(worktreeId);

    const chatSupport = resolveWorktreeAgentChatSupport(ctx, worktree, "chat");
    if (!chatSupport.ok) {
      return errorResponse(chatSupport.error, chatSupport.status);
    }

    const result =
      chatSupport.data.provider === "claude"
        ? await claudeConversationService.attachWorktreeConversation(worktree)
        : await worktreeConversationService.attachWorktreeConversation(worktree);
    return result.ok
      ? jsonResponse(withClaudeLiveConversation(ctx, result.data))
      : errorResponse(result.error, result.status);
  }

  async function apiGetAgentsWorktreeHistory(id: string): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    const worktree = await findAgentsWorktree(ctx, worktreeId);
    if (!worktree) return agentsWorktreeNotFound(worktreeId);

    const chatSupport = resolveWorktreeAgentChatSupport(ctx, worktree, "chat");
    if (!chatSupport.ok) {
      return errorResponse(chatSupport.error, chatSupport.status);
    }

    const result =
      chatSupport.data.provider === "claude"
        ? await claudeConversationService.readWorktreeConversation(worktree)
        : await worktreeConversationService.readWorktreeConversation(worktree);
    return result.ok
      ? jsonResponse(withClaudeLiveConversation(ctx, result.data))
      : errorResponse(result.error, result.status);
  }

  async function apiSendAgentsWorktreeMessage(id: string, req: Request): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    await disarmOneshotIfArmed(ctx, worktreeId, "agents-send-message");
    const parsed = await parseJsonBody(req, AgentsSendMessageRequestSchema);
    if (!parsed.ok) return parsed.response;

    const worktree = await findAgentsWorktree(ctx, worktreeId);
    if (!worktree) return agentsWorktreeNotFound(worktreeId);
    if (!worktree.mux) {
      return errorResponse("Open this worktree in the main dashboard before sending messages here", 409);
    }

    const chatSupport = resolveWorktreeAgentChatSupport(ctx, worktree, "chat");
    if (!chatSupport.ok) {
      return errorResponse(chatSupport.error, chatSupport.status);
    }

    if (chatSupport.data.provider === "codex") {
      const sendResult = await worktreeConversationService.sendWorktreeConversationMessage(worktree, parsed.data.text);
      if (!sendResult.ok) {
        return errorResponse(sendResult.error, sendResult.status);
      }
      await setAgentTerminalStale(worktree, true);
      return jsonResponse(sendResult.data);
    }

    const conversationResult = await claudeConversationService.readWorktreeConversation(worktree);
    if (!conversationResult.ok) {
      return errorResponse(conversationResult.error, conversationResult.status);
    }

    const streamingResponse = await sendClaudeStreamingMessage({
      worktree: worktree,
      text: parsed.data.text,
      conversationId: conversationResult.data.conversation.conversationId,
    });
    if (streamingResponse) return streamingResponse;

    const terminalWorktree = await resolveAgentsTerminalWorktree(worktreeId);
    if (!terminalWorktree.ok) return terminalWorktree.response;
    const sendResult = await sendTerminalPrompt(
      terminalWorktree.data.worktreeId,
      terminalWorktree.data.attachTarget,
      parsed.data.text,
      0,
      undefined,
      chatSupport.data.submitDelayMs,
    );
    if (!sendResult.ok) {
      return errorResponse(sendResult.error, 503);
    }

    // tmux send has no real turn id yet; history replaces this optimistic placeholder on refresh.
    return jsonResponse({
      conversationId: conversationResult.data.conversation.conversationId,
      turnId: `tmux:${crypto.randomUUID()}`,
      running: true,
      streaming: false,
    });
  }

  async function apiInterruptAgentsWorktree(id: string): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    await disarmOneshotIfArmed(ctx, worktreeId, "agents-interrupt");
    const worktree = await findAgentsWorktree(ctx, worktreeId);
    if (!worktree) return agentsWorktreeNotFound(worktreeId);
    if (!worktree.mux) {
      return errorResponse("Open this worktree in the main dashboard before interrupting it here", 409);
    }

    const chatSupport = resolveWorktreeAgentChatSupport(ctx, worktree, "interrupt");
    if (!chatSupport.ok) {
      return errorResponse(chatSupport.error, chatSupport.status);
    }

    if (chatSupport.data.provider === "codex") {
      const interruptResult = await worktreeConversationService.interruptWorktreeConversation(worktree);
      if (!interruptResult.ok) {
        return errorResponse(interruptResult.error, interruptResult.status);
      }
      await setAgentTerminalStale(worktree, true);
      return jsonResponse(interruptResult.data);
    }

    const conversationResult = await claudeConversationService.readWorktreeConversation(worktree);
    if (!conversationResult.ok) {
      return errorResponse(conversationResult.error, conversationResult.status);
    }
    const activeClaudeInterrupt = claudeConversationStreamService.interrupt(
      conversationResult.data.conversation.conversationId,
    );
    if (activeClaudeInterrupt.ok) {
      await setAgentTerminalStale(worktree, true);
      return jsonResponse({
        conversationId: conversationResult.data.conversation.conversationId,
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
      conversationId: conversationResult.data.conversation.conversationId,
      turnId: conversationResult.data.conversation.activeTurnId ?? `tmux:${crypto.randomUUID()}`,
      interrupted: true,
      streaming: false,
    });
  }

  // --- Server ---

  const terminalSocket = createTerminalSocket({
    prefix: instancePrefix,
    terminal: terminalAdapter,
    resolveTerminalWorktree: (worktreeId) => resolveTerminalWorktree(ctx, worktreeId),
    disarmOneshot: (worktreeId, reason) => {
      // Cheap path: in-memory check first — disk read + write only when
      // actually armed. Survives a re-arm on the same WS (no stale cache).
      if (projectRuntime.getWorktree(worktreeId)?.oneshot) void disarmOneshotIfArmed(ctx, worktreeId, reason);
    },
  });
  const agentsSocket = createAgentsSocket({
    prefix: instancePrefix,
    loadConversation: (worktreeId) => loadAgentsConversation(ctx, worktreeId),
    codexNotifications: ctx.codexAppServerClient,
    claudeStream: claudeConversationStreamService,
  });

  const routes: ProjectRoutes = {
    [projectApiPaths.streamAgentsWorktreeConversation]: agentsSocket.upgrade,

    [projectApiPaths.streamTerminal]: terminalSocket.upgrade,

    [projectApiPaths.attachAgentsWorktreeConversation]: {
      POST: worktreeRoute("POST", projectApiPaths.attachAgentsWorktreeConversation, (id) =>
        apiAttachAgentsWorktree(id),
      ),
    },

    [projectApiPaths.fetchAgentsWorktreeConversationHistory]: {
      GET: worktreeRoute("GET", projectApiPaths.fetchAgentsWorktreeConversationHistory, (id) =>
        apiGetAgentsWorktreeHistory(id),
      ),
    },

    [projectApiPaths.sendAgentsWorktreeConversationMessage]: {
      POST: worktreeRoute("POST", projectApiPaths.sendAgentsWorktreeConversationMessage, (id, req) =>
        apiSendAgentsWorktreeMessage(id, req),
      ),
    },

    [projectApiPaths.interruptAgentsWorktreeConversation]: {
      POST: worktreeRoute("POST", projectApiPaths.interruptAgentsWorktreeConversation, (id) =>
        apiInterruptAgentsWorktree(id),
      ),
    },
  };

  return {
    prefix: instancePrefix,
    routes: mergeRoutes(
      routes,
      createProjectRoutes(ctx, background),
      createWorktreeRoutes(ctx),
      createUploadRoutes(ctx),
      createWorktreeResourceRoutes(ctx),
      createIntegrationRoutes(ctx, background),
    ),
    wsHandlers: composeWsHandlers({ terminal: terminalSocket.handlers, agents: agentsSocket.handlers }),
    readWorktrees: (reconcileOptions) => readProjectWorktrees(ctx, reconcileOptions),
    startLight: background.start,
    stopLight: background.stop,
  };
}
