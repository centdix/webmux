import { resolve } from "node:path";
import type { TmuxTarget } from "@webmux/api-contract";
import { ClaudeCliClient } from "./adapters/claude-cli";
import { CodexAppServerClient } from "./adapters/codex-app-server";
import type { TerminalAttachTarget } from "./adapters/terminal";
import { buildWorktreeTmuxTarget } from "./adapters/tmux";
import type { AgentsUiWorktreeConversationResponse } from "./domain/agents-ui";
import type { ManagedWorktreeRuntimeState, OneshotMeta, ProjectSnapshot, WorktreeSnapshot } from "./domain/model";
import { log } from "./lib/log";
import type { WebmuxRuntime } from "./runtime";
import { resolveAgentChatSupport, type AgentChatSupportResult } from "./services/agent-chat-service";
import { getAgentDefinition } from "./services/agent-registry";
import { agentsWorktreeNotFoundMessage } from "./services/agents-ui-service";
import { buildArchivedWorktreePathSet, normalizeArchivePath } from "./services/archive-service";
import { ClaudeConversationService } from "./services/claude-conversation-service";
import { ClaudeConversationStreamService } from "./services/claude-conversation-stream-service";
import type { DashboardActivityTracker } from "./services/dashboard-activity";
import { LifecycleError } from "./services/lifecycle-service";
import { branchMatchesIssue, readAssignedIssues } from "./services/linear-service";
import type { PortRegistrationService } from "./services/port-registration-service";
import { createPrSyncState, type PrSyncState } from "./services/pr-service";
import type { ReconcileOptions } from "./services/reconciliation-service";
import { buildProjectSnapshot } from "./services/snapshot-service";
import { WorktreeBusyGuards } from "./services/worktree-busy-guards";
import { err, ok, type WorktreeConversationResult } from "./services/worktree-conversation-result";
import {
  WorktreeConversationService,
  resolveCodexAppServerLaunchContext,
} from "./services/worktree-conversation-service";
import {
  resolveRouteWorktree as resolveRouteWorktreeWith,
  resolveRouteWorktreeId as resolveRouteWorktreeIdWith,
  type WorktreeRouteResolverDependencies,
} from "./services/worktree-route-resolver";

/** Process-wide services every served project shares: the requested server
 *  port, the port registry, the dashboard activity tracker and the Linear
 *  issue claims. */
export interface ProjectAppDeps {
  /** The port the server was asked for, which can differ from the bound
   *  `WebmuxRuntime.port` (e.g. 0 lets the OS pick). */
  requestedPort: number;
  portRegistrationService: PortRegistrationService;
  dashboardActivity: DashboardActivityTracker;
  linearClaimedIssues: Map<string, string>;
}

/** The dependencies of one project, built once by `createProjectContext` and
 *  handed explicitly to its routes, sockets and background loops. */
export interface ProjectContext
  extends
    ProjectAppDeps,
    Pick<
      WebmuxRuntime,
      | "port"
      | "projectDir"
      | "config"
      | "customAgents"
      | "git"
      | "tmux"
      | "archiveStateService"
      | "projectRuntime"
      | "worktreeCreationTracker"
      | "runtimeNotifications"
      | "reconciliationService"
      | "lifecycleService"
    > {
  /** URL-path prefix the project's routes are mounted under. */
  prefix: string;
  prSyncState: PrSyncState;
  busyGuards: WorktreeBusyGuards;
  codexAppServerClient: CodexAppServerClient;
  worktreeConversationService: WorktreeConversationService;
  claudeConversationService: ClaudeConversationService;
  claudeConversationStreamService: ClaudeConversationStreamService;
}

export function createProjectContext(runtime: WebmuxRuntime, prefix: string, deps: ProjectAppDeps): ProjectContext {
  const { config, git, worktreeCreationTracker } = runtime;
  const codexAppServerClient = new CodexAppServerClient({
    clientName: "webmux-agents",
    clientVersion: "0.0.0",
  });
  const claudeCliClient = new ClaudeCliClient();
  return {
    ...deps,
    prefix,
    port: runtime.port,
    projectDir: runtime.projectDir,
    config,
    customAgents: runtime.customAgents,
    git,
    tmux: runtime.tmux,
    archiveStateService: runtime.archiveStateService,
    projectRuntime: runtime.projectRuntime,
    worktreeCreationTracker,
    runtimeNotifications: runtime.runtimeNotifications,
    reconciliationService: runtime.reconciliationService,
    lifecycleService: runtime.lifecycleService,
    prSyncState: createPrSyncState(),
    busyGuards: new WorktreeBusyGuards((worktreeId) => worktreeCreationTracker.has(worktreeId)),
    codexAppServerClient,
    worktreeConversationService: new WorktreeConversationService({
      appServer: codexAppServerClient,
      git,
      resolveLaunchContext: ({ worktree, meta }) =>
        resolveCodexAppServerLaunchContext({
          worktree,
          meta,
          profile: config.profiles[meta.profile],
        }),
    }),
    claudeConversationService: new ClaudeConversationService({
      claude: claudeCliClient,
      git,
    }),
    claudeConversationStreamService: new ClaudeConversationStreamService({
      claude: claudeCliClient,
    }),
  };
}

function routeResolverDeps(ctx: ProjectContext): WorktreeRouteResolverDependencies<ManagedWorktreeRuntimeState> {
  return {
    runtime: ctx.projectRuntime,
    reconcile: () => ctx.reconciliationService.reconcile(ctx.projectDir, { force: true }),
    guards: ctx.busyGuards,
  };
}

function resolveContextRouteWorktree(
  ctx: ProjectContext,
  worktreeId: string,
  requireIdle: boolean,
): Promise<ManagedWorktreeRuntimeState> {
  return resolveRouteWorktreeWith(worktreeId, routeResolverDeps(ctx), { requireIdle });
}

/** A route's worktree id, also while the worktree is still being created. */
export async function resolveRouteWorktreeId(ctx: ProjectContext, worktreeId: string): Promise<string> {
  return await resolveRouteWorktreeIdWith(worktreeId, routeResolverDeps(ctx));
}

/** A route's worktree, checked against the runtime. */
export async function resolveRouteWorktree(
  ctx: ProjectContext,
  worktreeId: string,
): Promise<ManagedWorktreeRuntimeState> {
  return await resolveContextRouteWorktree(ctx, worktreeId, false);
}

/** Like `resolveRouteWorktree`, and also 409 while the worktree is being created, removed, or has its tabs updated. */
export async function resolveIdleRouteWorktree(
  ctx: ProjectContext,
  worktreeId: string,
): Promise<ManagedWorktreeRuntimeState> {
  return await resolveContextRouteWorktree(ctx, worktreeId, true);
}

/** A create request names its target branch: 409 while another creation targets it, or while the
 *  worktree currently on it is busy. */
export function ensureCreateTargetNotBusy(ctx: ProjectContext, branch: string): void {
  if (ctx.worktreeCreationTracker.hasBranch(branch)) {
    throw new LifecycleError(`Worktree is being created: ${branch}`, 409);
  }
  const existing = ctx.projectRuntime.getWorktreeByBranch(branch);
  if (existing) ctx.busyGuards.ensureNotBusy(existing.worktreeId, branch);
}

export async function resolveTerminalWorktree(
  ctx: ProjectContext,
  worktreeId: string,
): Promise<{
  worktreeId: string;
  attachTarget: TerminalAttachTarget;
  agentName: WorktreeSnapshot["agentName"];
}> {
  let state = await resolveIdleRouteWorktree(ctx, worktreeId);
  if (!state.session.exists || !state.session.sessionName) {
    await ctx.reconciliationService.reconcile(ctx.projectDir);
    state = await resolveIdleRouteWorktree(ctx, worktreeId);
  }
  if (!state.session.exists || !state.session.sessionName) {
    throw new Error(`No open tmux window found for worktree: ${state.branch}`);
  }

  return {
    worktreeId: state.worktreeId,
    attachTarget: {
      ownerSessionName: state.session.sessionName,
      windowName: state.session.windowName,
    },
    agentName: state.agentName,
  };
}

/** Open a worktree, 409 while it is busy; returns where its window is. */
export async function openGuardedWorktree(
  ctx: ProjectContext,
  worktreeId: string,
  branch: string,
  options: { prompt?: string; oneshot?: OneshotMeta } = {},
): Promise<TmuxTarget> {
  return await ctx.busyGuards.withMutatingTab(worktreeId, branch, async () => {
    const startedAt = Date.now();
    const result = await ctx.lifecycleService.openWorktree(worktreeId, options);
    log.info(
      `[worktree:open] done branch=${result.branch} worktreeId=${result.worktreeId} ms=${Date.now() - startedAt}`,
    );
    return buildWorktreeTmuxTarget(ctx.projectDir, result.branch);
  });
}

export async function getWorktreeGitDirs(ctx: ProjectContext): Promise<Map<string, string>> {
  const gitDirs = new Map<string, string>();
  const projectRoot = resolve(ctx.projectDir);
  for (const entry of await ctx.git.listLiveWorktrees(projectRoot)) {
    if (entry.bare || resolve(entry.path) === projectRoot || !entry.branch) continue;
    gitDirs.set(entry.branch, await ctx.git.resolveWorktreeGitDir(entry.path));
  }
  return gitDirs;
}

export async function readProjectSnapshot(
  ctx: ProjectContext,
  reconcileOptions: ReconcileOptions = {},
): Promise<ProjectSnapshot> {
  const { config, projectRuntime, worktreeCreationTracker, customAgents } = ctx;
  const linearIssuesPromise = readAssignedIssues(config.integrations.linear.enabled);
  await ctx.reconciliationService.reconcile(ctx.projectDir, reconcileOptions);
  const archiveState = await ctx.archiveStateService.prune(
    projectRuntime.listWorktrees().map((worktree) => worktree.path),
  );
  const linearResult = await linearIssuesPromise;
  const archivedPaths = buildArchivedWorktreePathSet(archiveState);
  const linearIssues = linearResult.ok ? linearResult.data.issues : [];
  return buildProjectSnapshot({
    projectName: config.name,
    mainBranch: config.workspace.mainBranch,
    runtime: projectRuntime,
    creatingWorktrees: worktreeCreationTracker.list(),
    pendingCreations: worktreeCreationTracker.listPending(),
    notifications: ctx.runtimeNotifications.list(),
    isArchived: (path) => archivedPaths.has(normalizeArchivePath(path)),
    findLinearIssue: (branch) => {
      const match = linearIssues.find((issue) => branchMatchesIssue(branch, issue.branchName));
      return match
        ? {
            identifier: match.identifier,
            url: match.url,
            state: match.state,
          }
        : null;
    },
    findAgentLabel: (agentId) => {
      if (!agentId) return null;
      return getAgentDefinition(customAgents.list(), agentId)?.label ?? agentId;
    },
  });
}

export async function readProjectWorktrees(
  ctx: ProjectContext,
  reconcileOptions: ReconcileOptions = {},
): Promise<Pick<ProjectSnapshot, "worktrees" | "pendingCreations">> {
  const snapshot = await readProjectSnapshot(ctx, reconcileOptions);
  return { worktrees: snapshot.worktrees, pendingCreations: snapshot.pendingCreations };
}

/** The worktree's snapshot, or null (logged) when the project has no worktree with this id. */
export async function findAgentsWorktree(ctx: ProjectContext, worktreeId: string): Promise<WorktreeSnapshot | null> {
  const snapshot = await readProjectSnapshot(ctx);
  const worktree = snapshot.worktrees.find((worktree) => worktree.id === worktreeId) ?? null;
  if (!worktree) log.warn(`[api:404] agents worktree not found: ${worktreeId}`);
  return worktree;
}

export function resolveWorktreeAgentChatSupport(
  ctx: ProjectContext,
  worktree: WorktreeSnapshot,
  action: "chat" | "interrupt",
): AgentChatSupportResult {
  return resolveAgentChatSupport({
    agentId: worktree.agentName,
    agentLabel: worktree.agentLabel,
    agent: worktree.agentName ? getAgentDefinition(ctx.customAgents.list(), worktree.agentName) : null,
    action,
  });
}

function withClaudeLiveConversation(
  ctx: ProjectContext,
  response: AgentsUiWorktreeConversationResponse,
): AgentsUiWorktreeConversationResponse {
  if (response.conversation.provider !== "claudeCode") return response;

  const activeTurnId = ctx.claudeConversationStreamService.activeTurnId(response.conversation.conversationId);
  if (!activeTurnId) return response;

  return {
    ...response,
    conversation: {
      ...response.conversation,
      running: true,
      activeTurnId,
    },
  };
}

/** The worktree's conversation plus any live Claude turn: `attach` starts or resumes the
 *  provider session, `read` only reads its history. */
export async function loadWorktreeConversation(
  ctx: ProjectContext,
  worktreeId: string,
  mode: "attach" | "read",
): Promise<WorktreeConversationResult<AgentsUiWorktreeConversationResponse>> {
  const worktree = await findAgentsWorktree(ctx, worktreeId);
  if (!worktree) return err(404, agentsWorktreeNotFoundMessage(worktreeId));

  const chatSupport = resolveWorktreeAgentChatSupport(ctx, worktree, "chat");
  if (!chatSupport.ok) return err(chatSupport.status, chatSupport.error);

  const service =
    chatSupport.data.provider === "claude" ? ctx.claudeConversationService : ctx.worktreeConversationService;
  const result =
    mode === "attach"
      ? await service.attachWorktreeConversation(worktree)
      : await service.readWorktreeConversation(worktree);
  return result.ok ? ok(withClaudeLiveConversation(ctx, result.data)) : result;
}
