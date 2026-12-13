import { projectApiPaths } from "@webmux/api-contract";
import * as terminalAdapter from "./adapters/terminal";
import { mergeRoutes, type ProjectRoutes } from "./api-route";
import { disarmOneshotIfArmed } from "./services/oneshot-watcher-service";
import { createProjectBackgroundService } from "./services/project-background-service";
import type { ReconcileOptions } from "./services/reconciliation-service";
import type { ProjectSnapshot } from "./domain/model";
import type { WebmuxRuntime } from "./runtime";
import { composeWsHandlers, type WsHandlers } from "./sockets/protocol";
import { createAgentChatSocket } from "./sockets/agent-chat-socket";
import { createAgentsSocket } from "./sockets/agents-socket";
import { createTerminalSocket } from "./sockets/terminal-socket";
import { createProjectRoutes } from "./routes/project-routes";
import { createWorktreeRoutes } from "./routes/worktree-routes";
import { createUploadRoutes } from "./routes/upload-routes";
import { createWorktreeResourceRoutes } from "./routes/worktree-resource-routes";
import { createIntegrationRoutes } from "./routes/integration-routes";
import { createAgentsRoutes } from "./routes/agents-routes";
import {
  createProjectContext,
  getWorktreeGitDirs,
  openGuardedWorktree,
  loadWorktreeConversation,
  readProjectWorktrees,
  resolveAcpRouteWorktree,
  resolveRouteWorktree,
  resolveTerminalWorktree,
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
  /** The project stops being served: stop its ACP sessions. */
  dispose(): void;
  /** The worktrees with a chat turn in flight, which a server restart would cut (D4). */
  activeChatTurns(): Array<{ worktreeId: string; branch: string; waiting: boolean }>;
}

export function createProjectApp(runtime: WebmuxRuntime, instancePrefix: string, deps: ProjectAppDeps): ProjectApp {
  const ctx = createProjectContext(runtime, instancePrefix, deps);
  const stopAcpShutdown = deps.acpAdapters?.onShutdown(() => ctx.acpSessions.shutdown()) ?? ((): void => {});
  const background = createProjectBackgroundService({
    ...ctx,
    listWorktreeGitDirs: () => getWorktreeGitDirs(ctx),
    openWorktree: (worktreeId, branch) => openGuardedWorktree(ctx, worktreeId, branch),
  });
  const terminalSocket = createTerminalSocket({
    prefix: instancePrefix,
    terminal: terminalAdapter,
    resolveTerminalWorktree: (worktreeId) => resolveTerminalWorktree(ctx, worktreeId),
    disarmOneshot: (worktreeId, reason) => {
      // Cheap path: in-memory check first — disk read + write only when
      // actually armed. Survives a re-arm on the same WS (no stale cache).
      if (ctx.projectRuntime.getWorktree(worktreeId)?.oneshot) void disarmOneshotIfArmed(ctx, worktreeId, reason);
    },
  });
  const agentsSocket = createAgentsSocket({
    prefix: instancePrefix,
    // The history plus any live Claude turn the socket starts from.
    loadConversation: async (id) => {
      let worktreeId: string;
      try {
        ({ worktreeId } = await resolveRouteWorktree(ctx, id));
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      const result = await loadWorktreeConversation(ctx, worktreeId, "read");
      return result.ok ? result : { ok: false, message: result.error };
    },
    codexNotifications: ctx.codexAppServerClient,
    claudeStream: ctx.claudeConversationStreamService,
  });

  const agentChatSocket = createAgentChatSocket({
    prefix: instancePrefix,
    resolve: async (id) => {
      try {
        return await resolveAcpRouteWorktree(ctx, id);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    attach: (worktreeId) => ctx.acpSessions.attach(worktreeId),
    snapshot: (worktreeId) => ctx.acpSessions.snapshot(worktreeId),
    subscribe: (worktreeId, listener) => ctx.acpSessions.subscribe(worktreeId, listener),
  });

  return {
    prefix: instancePrefix,
    routes: mergeRoutes(
      {
        [projectApiPaths.streamAgentsWorktreeConversation]: agentsSocket.upgrade,
        [projectApiPaths.streamTerminal]: terminalSocket.upgrade,
        [projectApiPaths.streamAgentChat]: agentChatSocket.upgrade,
      },
      createProjectRoutes(ctx, background),
      createWorktreeRoutes(ctx),
      createUploadRoutes(ctx),
      createWorktreeResourceRoutes(ctx),
      createIntegrationRoutes(ctx, background),
      createAgentsRoutes(ctx),
    ),
    wsHandlers: composeWsHandlers({
      terminal: terminalSocket.handlers,
      agents: agentsSocket.handlers,
      chat: agentChatSocket.handlers,
    }),
    readWorktrees: (reconcileOptions) => readProjectWorktrees(ctx, reconcileOptions),
    startLight: background.start,
    stopLight: background.stop,
    activeChatTurns: () =>
      ctx.acpSessions.activeTurns().map((turn) => ({
        ...turn,
        branch: ctx.projectRuntime.getWorktree(turn.worktreeId)?.branch ?? turn.worktreeId,
      })),
    dispose: () => {
      stopAcpShutdown();
      void ctx.acpSessions.shutdown();
    },
  };
}
