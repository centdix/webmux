import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  AgentsSendMessageRequestSchema,
  projectApiPaths,
  NotificationIdParamsSchema,
  PullMainRequestSchema,
  RegisterWorktreeArtifactRequestSchema,
  RegisterWorktreePortRequestSchema,
  RunIdParamsSchema,
  ToggleEnabledRequestSchema,
  WorktreeArtifactParamsSchema,
  WorktreePortParamsSchema,
} from "@webmux/api-contract";
import { log } from "./lib/log";
import * as terminalAdapter from "./adapters/terminal";
import { interruptPrompt, sendPrompt as sendTerminalPrompt, type TerminalAttachTarget } from "./adapters/terminal";
import { hasValidControlToken } from "./adapters/control-token";
import { readWorktreeMeta, writeWorktreeMeta } from "./adapters/fs";
import { persistLocalGitHubConfig, persistLocalLinearConfig } from "./adapters/config";
import { jsonResponse, errorResponse } from "./lib/http";
import { catching, mergeRoutes, paramsRoute, route, routeLabel, worktreeRoute, type ProjectRoutes } from "./api-route";
import { parseJsonBody, parseParams } from "./api-validation";
import { buildLinearIssuesResponse, fetchAssignedIssues } from "./services/linear-service";
import { linkOpenedPr, syncPrStatus } from "./services/pr-service";
import { disarmOneshotIfArmed } from "./services/oneshot-watcher-service";
import { pullMainBranch, forcePullMainBranch } from "./services/auto-pull-service";
import { createProjectBackgroundService } from "./services/project-background-service";
import { classifyAgentsTerminalWorktreeError } from "./services/agents-ui-action-service";
import type { ReconcileOptions } from "./services/reconciliation-service";
import { isPendingClaudeConversationId } from "./services/claude-conversation-service";
import {
  buildClaudeStreamingLaunchContext,
  type ClaudeStreamingLaunchContext,
} from "./services/claude-streaming-launch-service";
import { parseRuntimeEvent } from "./domain/events";
import type { ManagedWorktreeRuntimeState, ProjectSnapshot, WorktreeSnapshot } from "./domain/model";
import type { WebmuxRuntime } from "./runtime";
import {
  deleteWorktreeArtifact,
  fetchWorktreeArtifactContent,
  listWorktreeArtifacts,
  registerWorktreeArtifact,
  type WorktreeArtifactApiDeps,
} from "./services/worktree-artifact-api";
import {
  deleteWorktreePort,
  listWorktreePorts,
  registerWorktreePort,
  type WorktreePortApiDeps,
} from "./services/worktree-port-api";
import { composeWsHandlers, type WsHandlers } from "./sockets/protocol";
import { createAgentsSocket, loadAgentsConversation } from "./sockets/agents-socket";
import { createTerminalSocket } from "./sockets/terminal-socket";
import { createProjectRoutes } from "./routes/project-routes";
import { createWorktreeRoutes } from "./routes/worktree-routes";
import { createUploadRoutes } from "./routes/upload-routes";
import {
  agentsWorktreeNotFoundMessage,
  createProjectContext,
  getWorktreeGitDirs,
  openGuardedWorktree,
  readProjectWorktrees,
  findAgentsWorktree,
  resolveIdleRouteWorktree,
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
    projectDir: PROJECT_DIR,
    config,
    git,
    projectRuntime,
    runtimeNotifications,
    reconciliationService,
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

  async function apiRuntimeEvent(req: Request): Promise<Response> {
    if (!(await hasValidControlToken(req))) {
      return new Response("Unauthorized", { status: 401 });
    }

    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return errorResponse("Invalid JSON", 400);
    }
    const event = parseRuntimeEvent(raw);
    if (!event) return errorResponse("Invalid runtime event body", 400);

    let worktree: ManagedWorktreeRuntimeState;
    try {
      worktree = projectRuntime.applyEvent(event);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("Unknown worktree id")) {
        await reconciliationService.reconcile(PROJECT_DIR);
        try {
          worktree = projectRuntime.applyEvent(event);
        } catch (retryError) {
          const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
          if (retryMessage.includes("Unknown worktree id")) {
            return errorResponse(retryMessage, 404);
          }
          throw retryError;
        }
      } else {
        throw error;
      }
    }

    if (event.type === "pr_opened" && event.url) {
      const { linkedRepos } = config.integrations.github;
      if (await linkOpenedPr(await git.resolveWorktreeGitDir(worktree.path), event.url, linkedRepos)) {
        void syncPrStatus(() => getWorktreeGitDirs(ctx), linkedRepos, PROJECT_DIR, ctx.prSyncState).catch(
          (err: unknown) => {
            log.error(`[pr] sync after pr_opened failed: ${err}`);
          },
        );
      }
    }

    const notification = runtimeNotifications.recordEvent(event, worktree.branch);
    return jsonResponse({
      ok: true,
      ...(notification ? { notification } : {}),
    });
  }

  async function apiSetLinearAutoCreate(req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, ToggleEnabledRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    background.setLinearAutoCreateEnabled(body.enabled);
    log.info(`[config] Linear auto-create worktrees ${body.enabled ? "enabled" : "disabled"}`);

    await persistLocalLinearConfig(PROJECT_DIR, { autoCreateWorktrees: body.enabled });

    return jsonResponse({ ok: true, enabled: body.enabled });
  }

  async function apiSetAutoRemoveOnMerge(req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, ToggleEnabledRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    background.setAutoRemoveOnMergeEnabled(body.enabled);
    log.info(`[config] Auto-remove on merge ${body.enabled ? "enabled" : "disabled"}`);

    await persistLocalGitHubConfig(PROJECT_DIR, { autoRemoveOnMerge: body.enabled });

    return jsonResponse({ ok: true, enabled: body.enabled });
  }

  async function apiPullMain(req: Request): Promise<Response> {
    const raw: unknown = await req.json().catch(() => ({}));
    const parsed = PullMainRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResponse("Invalid request body", 400);
    }
    const force = parsed.data.force === true;
    const repo = parsed.data.repo ?? "";

    let projectRoot = PROJECT_DIR;
    if (repo) {
      const linkedRepo = config.integrations.github.linkedRepos.find((lr) => lr.alias === repo);
      if (!linkedRepo) return errorResponse(`Unknown linked repo: ${repo}`, 404);
      if (!linkedRepo.dir) return errorResponse(`Linked repo "${repo}" has no dir configured`, 400);
      const resolvedDir = resolve(PROJECT_DIR, linkedRepo.dir);
      const repoRoot = await git.resolveRepoRoot(resolvedDir);
      if (!repoRoot) return errorResponse(`Linked repo "${repo}" dir is not a git repository: ${resolvedDir}`, 400);
      projectRoot = repoRoot;
    }

    // NOTE: linked repos inherit the project's mainBranch setting — if a linked
    // repo uses a different default branch this will need a per-repo override.
    const deps = { git, projectRoot, mainBranch: config.workspace.mainBranch };
    const result = force ? await forcePullMainBranch(deps) : await pullMainBranch(deps);

    log.info(`[pull-main] ${repo || "main"} ${force ? "force " : ""}pull: ${result.status}`);
    return jsonResponse(result);
  }

  async function apiGetLinearIssues(): Promise<Response> {
    const apiKey = Bun.env.LINEAR_API_KEY;
    const fetchResult = config.integrations.linear.enabled && apiKey?.trim() ? await fetchAssignedIssues() : undefined;
    const result = buildLinearIssuesResponse({
      integrationEnabled: config.integrations.linear.enabled,
      apiKey,
      fetchResult,
    });
    if (!result.ok) return errorResponse(result.error, 502);
    return jsonResponse(result.data);
  }

  const worktreePortApiDeps: WorktreePortApiDeps = {
    projectDir: PROJECT_DIR,
    portRegistrations: ctx.portRegistrationService,
  };

  async function apiListWorktreePorts(id: string): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    return listWorktreePorts(worktreePortApiDeps, worktreeId);
  }

  async function apiRegisterWorktreePort(id: string, req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, RegisterWorktreePortRequestSchema);
    if (!parsed.ok) return parsed.response;
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    return registerWorktreePort(worktreePortApiDeps, worktreeId, parsed.data);
  }

  async function apiDeleteWorktreePort(id: string, label: string): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    return deleteWorktreePort(worktreePortApiDeps, worktreeId, label);
  }

  const worktreeArtifactApiDeps: WorktreeArtifactApiDeps = {
    resolveGitDir: (worktreePath) => git.resolveWorktreeGitDir(worktreePath),
    notifications: runtimeNotifications,
  };

  async function apiListWorktreeArtifacts(id: string): Promise<Response> {
    return listWorktreeArtifacts(worktreeArtifactApiDeps, await resolveRouteWorktree(ctx, id));
  }

  async function apiRegisterWorktreeArtifact(id: string, req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, RegisterWorktreeArtifactRequestSchema);
    if (!parsed.ok) return parsed.response;
    return registerWorktreeArtifact(worktreeArtifactApiDeps, await resolveIdleRouteWorktree(ctx, id), parsed.data);
  }

  async function apiDeleteWorktreeArtifact(id: string, artifactId: string): Promise<Response> {
    return deleteWorktreeArtifact(worktreeArtifactApiDeps, await resolveIdleRouteWorktree(ctx, id), artifactId);
  }

  async function apiFetchWorktreeArtifactContent(id: string, artifactId: string): Promise<Response> {
    return fetchWorktreeArtifactContent(worktreeArtifactApiDeps, await resolveRouteWorktree(ctx, id), artifactId);
  }

  const MAX_DIFF_BYTES = 200 * 1024;

  async function apiGetWorktreeDiff(id: string): Promise<Response> {
    const state = await resolveIdleRouteWorktree(ctx, id);
    const uncommitted = await git.readDiff(state.path);
    const gitStatus = await git.readStatus(state.path);
    const unpushedCommits = await git.listUnpushedCommits(state.path);

    const truncated = uncommitted.length > MAX_DIFF_BYTES;
    return jsonResponse({
      uncommitted: truncated ? uncommitted.slice(0, MAX_DIFF_BYTES) : uncommitted,
      uncommittedTruncated: truncated,
      gitStatus,
      unpushedCommits,
    });
  }

  async function apiCiLogs(runId: number): Promise<Response> {
    const proc = Bun.spawn(["gh", "run", "view", String(runId), "--log-failed"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    if (exitCode === 0) {
      const logs = await new Response(proc.stdout).text();
      return jsonResponse({ logs });
    }
    const stderr = (await new Response(proc.stderr).text()).trim();
    return errorResponse(`Failed to fetch logs: ${stderr || "unknown error"}`, 502);
  }

  function parseRunIdParam(
    params: Record<string, string>,
  ): { ok: true; data: number } | { ok: false; response: Response } {
    const parsed = parseParams(params, RunIdParamsSchema);
    if (!parsed.ok) return parsed;
    return {
      ok: true,
      data: parsed.data.runId,
    };
  }

  function parseNotificationIdParam(
    params: Record<string, string>,
  ): { ok: true; data: number } | { ok: false; response: Response } {
    const parsed = parseParams(params, NotificationIdParamsSchema);
    if (!parsed.ok) return parsed;
    return {
      ok: true,
      data: parsed.data.id,
    };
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

    [projectApiPaths.postRuntimeEvent]: {
      POST: route("POST", projectApiPaths.postRuntimeEvent, (req) => apiRuntimeEvent(req)),
    },

    [projectApiPaths.worktreePorts]: {
      GET: worktreeRoute("GET", projectApiPaths.worktreePorts, (id) => apiListWorktreePorts(id)),
      POST: worktreeRoute("POST", projectApiPaths.worktreePorts, (id, req) => apiRegisterWorktreePort(id, req)),
    },

    [projectApiPaths.deleteWorktreePort]: {
      DELETE: paramsRoute("DELETE", projectApiPaths.deleteWorktreePort, WorktreePortParamsSchema, ({ id, label }) =>
        apiDeleteWorktreePort(id, label),
      ),
    },

    [projectApiPaths.worktreeArtifacts]: {
      GET: worktreeRoute("GET", projectApiPaths.worktreeArtifacts, (id) => apiListWorktreeArtifacts(id)),
      POST: worktreeRoute("POST", projectApiPaths.worktreeArtifacts, (id, req) => apiRegisterWorktreeArtifact(id, req)),
    },

    [projectApiPaths.deleteWorktreeArtifact]: {
      DELETE: paramsRoute(
        "DELETE",
        projectApiPaths.deleteWorktreeArtifact,
        WorktreeArtifactParamsSchema,
        ({ id, artifactId }) => apiDeleteWorktreeArtifact(id, artifactId),
      ),
    },

    [projectApiPaths.fetchWorktreeArtifactContent]: {
      GET: paramsRoute(
        "GET",
        projectApiPaths.fetchWorktreeArtifactContent,
        WorktreeArtifactParamsSchema,
        ({ id, artifactId }) => apiFetchWorktreeArtifactContent(id, artifactId),
      ),
    },

    [projectApiPaths.fetchWorktreeDiff]: {
      GET: worktreeRoute("GET", projectApiPaths.fetchWorktreeDiff, (id) => apiGetWorktreeDiff(id)),
    },

    [projectApiPaths.fetchLinearIssues]: {
      GET: route("GET", projectApiPaths.fetchLinearIssues, () => apiGetLinearIssues()),
    },

    [projectApiPaths.setLinearAutoCreate]: {
      PUT: route("PUT", projectApiPaths.setLinearAutoCreate, (req) => apiSetLinearAutoCreate(req)),
    },

    [projectApiPaths.setAutoRemoveOnMerge]: {
      PUT: route("PUT", projectApiPaths.setAutoRemoveOnMerge, (req) => apiSetAutoRemoveOnMerge(req)),
    },

    [projectApiPaths.pullMain]: {
      POST: route("POST", projectApiPaths.pullMain, (req) => apiPullMain(req)),
    },

    [projectApiPaths.fetchCiLogs]: {
      GET: (req) => {
        const parsed = parseRunIdParam(req.params);
        if (!parsed.ok) return parsed.response;
        return catching(routeLabel("GET", projectApiPaths.fetchCiLogs, { runId: String(parsed.data) }), () =>
          apiCiLogs(parsed.data),
        );
      },
    },

    [projectApiPaths.dismissNotification]: {
      POST: (req) => {
        const parsed = parseNotificationIdParam(req.params);
        if (!parsed.ok) return parsed.response;
        const id = parsed.data;
        if (!runtimeNotifications.dismiss(id)) return errorResponse("Not found", 404);
        return jsonResponse({ ok: true });
      },
    },
  };

  return {
    prefix: instancePrefix,
    routes: mergeRoutes(
      routes,
      createProjectRoutes(ctx, background),
      createWorktreeRoutes(ctx),
      createUploadRoutes(ctx),
    ),
    wsHandlers: composeWsHandlers({ terminal: terminalSocket.handlers, agents: agentsSocket.handlers }),
    readWorktrees: (reconcileOptions) => readProjectWorktrees(ctx, reconcileOptions),
    startLight: background.start,
    stopLight: background.stop,
  };
}
