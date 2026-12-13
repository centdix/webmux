import { resolve } from "node:path";
import type { TmuxTarget } from "@webmux/api-contract";
import type { AgentChatAgent, AgentMode } from "@webmux/api-contract";
import { type AcpAdapterLauncher, type AcpAdapterRegistry, createAcpAdapterLauncher } from "./adapters/acp-process";
import { ClaudeCliClient } from "./adapters/claude-cli";
import { CodexAppServerClient } from "./adapters/codex-app-server";
import type { TerminalAttachTarget } from "./adapters/terminal";
import { buildWorktreeTmuxTarget } from "./adapters/tmux";
import type { AgentsUiWorktreeConversationResponse } from "./domain/agents-ui";
import type { ManagedWorktreeRuntimeState, OneshotMeta, ProjectSnapshot, WorktreeSnapshot } from "./domain/model";
import { log } from "./lib/log";
import type { WebmuxRuntime } from "./runtime";
import { AcpSessionService } from "./services/acp-session-service";
import {
  resolveAcpChatAgent,
  resolveAcpWorktreeTarget,
  fileConfigChoices,
  fileTurnMarkers,
  saveAcpSessionId,
} from "./services/acp-worktree-target";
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
import { resolveRouteWorktree as resolveRouteWorktreeWith } from "./services/worktree-route-resolver";
import { publishRuntimeEvent, type RuntimeEventPublisherDeps } from "./services/runtime-event-service";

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
  /** The server's ACP adapters; null when chat over ACP is off (`WEBMUX_ACP` unset). */
  acpAdapters: AcpAdapterRegistry | null;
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
  acpSessions: AcpSessionService;
}

export function createProjectContext(runtime: WebmuxRuntime, prefix: string, deps: ProjectAppDeps): ProjectContext {
  const { config, git, worktreeCreationTracker } = runtime;
  const codexAppServerClient = new CodexAppServerClient({
    clientName: "webmux-agents",
    clientVersion: "0.0.0",
  });
  const claudeCliClient = new ClaudeCliClient();
  const acpSessions = new AcpSessionService({
    launch: deps.acpAdapters ? createAcpAdapterLauncher(deps.acpAdapters) : acpDisabledLauncher,
    resolveTarget: (worktreeId) => resolveContextAcpTarget(ctx, worktreeId),
    saveSessionId: (target, sessionId) => saveAcpSessionId(target, sessionId, new Date()),
    turnMarkers: fileTurnMarkers,
    configChoices: fileConfigChoices,
    emitRuntimeEvent: (event) => {
      void publishRuntimeEvent(runtimeEventPublisher(ctx), event).catch((error: unknown) => {
        log.error(
          `[acp] runtime event ${event.type} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    },
  });
  const ctx: ProjectContext = {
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
    acpSessions,
  };
  runtime.lifecycleService.bindAgentChat({
    canChat: (agent, profile) =>
      resolveAcpChatAgent({ enabled: deps.acpAdapters !== null, agent, runtime: profile.runtime }) !== null,
    isRunning: (worktreeId) => acpSessions.activity(worktreeId)?.running === true,
    stop: (worktreeId) => acpSessions.stop(worktreeId),
    startTurn: (worktreeId, text) => {
      void acpSessions.send(worktreeId, text).then(
        (sent) => {
          if (!sent.ok) log.warn(`[acp] worktreeId=${worktreeId} first turn not sent: ${sent.error}`);
        },
        (error: unknown) => {
          log.error(
            `[acp] worktreeId=${worktreeId} first turn failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        },
      );
    },
  });
  return ctx;
}

const acpDisabledLauncher: AcpAdapterLauncher = async () => ({ ok: false, error: "Chat over ACP is off" });

/** The ACP agent a worktree's chat runs on, or null when the worktree is not in chat mode (its stored
 *  `agentMode`, as long as the agent can chat: see `resolveAcpChatAgent` and `effectiveAgentMode`). */
export function resolveWorktreeAcpAgent(ctx: ProjectContext, worktreeId: string): AgentChatAgent | null {
  const state = ctx.projectRuntime.getWorktree(worktreeId);
  return state?.agentMode === "chat" ? resolveCapableAcpAgent(ctx, state) : null;
}

type AgentModeContext = Pick<ProjectContext, "projectRuntime" | "acpAdapters" | "customAgents" | "config"> & {
  acpSessions: Pick<AcpSessionService, "activity">;
};

/** The ACP agent the worktree could chat with, whatever its mode; null when it cannot chat at all. */
function resolveCapableAcpAgent(ctx: AgentModeContext, state: ManagedWorktreeRuntimeState): AgentChatAgent | null {
  if (!state.agentName) return null;
  return resolveAcpChatAgent({
    enabled: ctx.acpAdapters !== null,
    agent: getAgentDefinition(ctx.customAgents.list(), state.agentName),
    runtime: state.profile ? (ctx.config.profiles[state.profile]?.runtime ?? null) : null,
  });
}

async function resolveContextAcpTarget(
  ctx: ProjectContext,
  worktreeId: string,
): ReturnType<typeof resolveAcpWorktreeTarget> {
  const agent = resolveWorktreeAcpAgent(ctx, worktreeId);
  const state = ctx.projectRuntime.getWorktree(worktreeId);
  if (!agent || !state) return err(409, ACP_CHAT_OFF_MESSAGE);
  return await resolveAcpWorktreeTarget({
    worktreeId,
    agent,
    worktreePath: state.path,
    gitDir: await ctx.git.resolveWorktreeGitDir(state.path),
    profiles: ctx.config.profiles,
  });
}

export const ACP_CHAT_OFF_MESSAGE =
  "This worktree is not in chat mode (it needs WEBMUX_ACP=1, a host profile, Claude or Codex, and: webmux mode <worktree> chat)";

/** How the worktree's agent runs, and whether its chat waits for an approval or an answer. */
export function resolveWorktreeAgentMode(
  ctx: AgentModeContext,
  worktreeId: string,
): { agentMode: AgentMode | null; agentWaiting: boolean } {
  const state = ctx.projectRuntime.getWorktree(worktreeId);
  // An armed oneshot runs its TUI unattended: no mode to pick (D6).
  if (!state || state.oneshot || !resolveCapableAcpAgent(ctx, state)) return { agentMode: null, agentWaiting: false };
  if (state.agentMode !== "chat") return { agentMode: "terminal", agentWaiting: false };
  return { agentMode: "chat", agentWaiting: ctx.acpSessions.activity(worktreeId)?.waiting === true };
}

/** The route's worktree id when its chat runs over ACP; 409 otherwise. Throws like `resolveRouteWorktree`. */
export async function resolveAcpRouteWorktree(
  ctx: ProjectContext,
  id: string,
): Promise<WorktreeConversationResult<string>> {
  const { worktreeId } = await resolveRouteWorktree(ctx, id);
  return resolveWorktreeAcpAgent(ctx, worktreeId) ? ok(worktreeId) : err(409, ACP_CHAT_OFF_MESSAGE);
}

/** Where runtime events of this project go, whoever reports them (hooks, ACP sessions). */
export function runtimeEventPublisher(ctx: ProjectContext): RuntimeEventPublisherDeps {
  return {
    projectDir: ctx.projectDir,
    projectRuntime: ctx.projectRuntime,
    reconcile: () => ctx.reconciliationService.reconcile(ctx.projectDir),
    resolveWorktreeGitDir: (path) => ctx.git.resolveWorktreeGitDir(path),
    linkedRepos: ctx.config.integrations.github.linkedRepos,
    prSyncState: ctx.prSyncState,
    listWorktreeGitDirs: () => getWorktreeGitDirs(ctx),
    runtimeNotifications: ctx.runtimeNotifications,
  };
}

function resolveContextRouteWorktree(
  ctx: ProjectContext,
  worktreeId: string,
  requireIdle: boolean,
): Promise<ManagedWorktreeRuntimeState> {
  return resolveRouteWorktreeWith(
    worktreeId,
    {
      runtime: ctx.projectRuntime,
      reconcile: () => ctx.reconciliationService.reconcile(ctx.projectDir, { force: true }),
      guards: ctx.busyGuards,
    },
    { requireIdle },
  );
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
    findAgentMode: (worktreeId) => resolveWorktreeAgentMode(ctx, worktreeId),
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
  // One writer per session: a worktree chatting over ACP never goes through the old chat paths.
  if (resolveWorktreeAcpAgent(ctx, worktree.id)) {
    return { ok: false, error: "This worktree chats over ACP: use the /chat routes", status: 409 };
  }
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
