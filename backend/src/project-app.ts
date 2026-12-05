import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import {
  AgentsSendMessageRequestSchema,
  projectApiPaths,
  AvailableBranchesQuerySchema,
  CreateWorktreeRequestSchema,
  NotificationIdParamsSchema,
  OpenWorktreeRequestSchema,
  PruneWorktreesRequestSchema,
  PullMainRequestSchema,
  RemoveWorktreeRequestSchema,
  RegisterWorktreeArtifactRequestSchema,
  RegisterWorktreePortRequestSchema,
  RunIdParamsSchema,
  SendWorktreePromptRequestSchema,
  SetWorktreeArchivedRequestSchema,
  SetWorktreeLabelRequestSchema,
  SetWorktreeProfileRequestSchema,
  ToggleEnabledRequestSchema,
  WorktreeIdParamsSchema,
  WorktreeArtifactParamsSchema,
  WorktreePortParamsSchema,
  WorktreeTabParamsSchema,
} from "@webmux/api-contract";
import { log } from "./lib/log";
import {
  attach,
  detach,
  interruptPrompt,
  write,
  resize,
  selectPane,
  sendKeys,
  getScrollback,
  setCallbacks,
  clearCallbacks,
  sendPrompt as sendTerminalPrompt,
  type TerminalAttachTarget,
} from "./adapters/terminal";
import { hasValidControlToken } from "./adapters/control-token";
import { buildWorktreeTmuxTarget } from "./adapters/tmux";
import { readWorktreeMeta, writeWorktreeMeta } from "./adapters/fs";
import type { CodexAppServerNotification } from "./adapters/codex-app-server";
import {
  getDefaultProfileName,
  persistLocalGitHubConfig,
  persistLocalLinearConfig,
  type ProjectConfig,
} from "./adapters/config";
import { jsonResponse, errorResponse } from "./lib/http";
import { catching, paramsRoute, route, routeLabel, worktreeRoute, type ProjectRoutes } from "./api-route";
import { isRecord } from "./lib/type-guards";
import { parseJsonBody, parseOptionalJsonBody, parseParams, parseQuery } from "./api-validation";
import { resolveAgentTerminalSubmitDelayMs } from "./services/agent-chat-service";
import { getAgentDefinition, listAgentSummaries } from "./services/agent-registry";
import { buildLinearIssuesResponse, fetchAssignedIssues } from "./services/linear-service";
import { buildSeedFromLinear, defaultSeedFromLinearDeps, applyFromLinearSeed } from "./services/linear-seed-service";
import { buildCreateWorktreeTargets, resolveSelectedAgentIds } from "./services/lifecycle-service";
import { buildNativeTerminalLaunch, buildNativeTerminalTmuxCommand } from "./services/native-terminal-service";
import { linkOpenedPr, syncPrStatus } from "./services/pr-service";
import { disarmOneshotIfArmed, normalizeOneshotConfig } from "./services/oneshot-watcher-service";
import { pullMainBranch, forcePullMainBranch } from "./services/auto-pull-service";
import { createProjectBackgroundService } from "./services/project-background-service";
import { AgentsConversationStreamSession, readAgentsNotificationThreadId } from "./services/agents-ui-stream-service";
import { classifyAgentsTerminalWorktreeError } from "./services/agents-ui-action-service";
import type { ReconcileOptions } from "./services/reconciliation-service";
import { planTerminalResize } from "./services/terminal-resize-plan";
import { isPendingClaudeConversationId } from "./services/claude-conversation-service";
import {
  buildClaudeStreamingLaunchContext,
  type ClaudeStreamingLaunchContext,
} from "./services/claude-streaming-launch-service";
import { parseRuntimeEvent } from "./domain/events";
import type { AgentsUiConversationMessage, AgentsUiWorktreeConversationResponse } from "./domain/agents-ui";
import type { ManagedWorktreeRuntimeState, ProjectSnapshot, WorktreeSnapshot } from "./domain/model";
import { isValidBranchName } from "./domain/policies";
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
import {
  parseWsMessage,
  sendAgentsWs,
  sendWs,
  type AgentsWsData,
  type TerminalWsData,
  type WsHandlers,
} from "./sockets/protocol";
import {
  createProjectContext,
  ensureCreateTargetNotBusy,
  getWorktreeGitDirs,
  openGuardedWorktree,
  readProjectSnapshot,
  resolveAgentsWorktree,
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
  const background = createProjectBackgroundService(ctx);
  const {
    projectDir: PROJECT_DIR,
    config,
    customAgents,
    git,
    projectRuntime,
    worktreeCreationTracker,
    runtimeNotifications,
    reconciliationService,
    lifecycleService,
    busyGuards,
    codexAppServerClient,
    worktreeConversationService,
    claudeConversationService,
    claudeConversationStreamService,
  } = ctx;

  function getFrontendConfig(): {
    name: string;
    profiles: Array<{ name: string; systemPrompt?: string }>;
    agents: ReturnType<typeof listAgentSummaries>;
    defaultProfileName: string;
    defaultAgentId: ProjectConfig["workspace"]["defaultAgent"];
    autoName: boolean;
    startupEnvs: ProjectConfig["startupEnvs"];
    linkedRepos: Array<{ alias: string; dir?: string }>;
    linearAutoCreateWorktrees: boolean;
    autoRemoveOnMerge: boolean;
    projectDir: string;
    mainBranch: string;
    ide: ProjectConfig["workspace"]["ide"];
  } {
    const defaultProfileName = getDefaultProfileName(config);
    const orderedProfileEntries = Object.entries(config.profiles).sort(([left], [right]) => {
      if (left === defaultProfileName) return -1;
      if (right === defaultProfileName) return 1;
      return 0;
    });

    return {
      name: config.name,
      profiles: orderedProfileEntries.map(([name, profile]) => ({
        name,
        ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
      })),
      agents: listAgentSummaries(customAgents.list()),
      defaultProfileName,
      defaultAgentId: config.workspace.defaultAgent,
      autoName: config.autoName !== null,
      startupEnvs: config.startupEnvs,
      linkedRepos: config.integrations.github.linkedRepos.map((lr) => ({
        alias: lr.alias,
        ...(lr.dir ? { dir: resolve(PROJECT_DIR, lr.dir) } : {}),
      })),
      linearAutoCreateWorktrees: background.isLinearAutoCreateEnabled(),
      autoRemoveOnMerge: background.isAutoRemoveOnMergeEnabled(),
      projectDir: PROJECT_DIR,
      mainBranch: config.workspace.mainBranch,
      ide: config.workspace.ide,
    };
  }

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

  async function apiGetNativeTerminalLaunch(id: string): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    await reconciliationService.reconcile(PROJECT_DIR);
    const launch = buildNativeTerminalLaunch({
      branch,
      state: projectRuntime.getWorktree(worktreeId),
      tmuxCommand: buildNativeTerminalTmuxCommand(Bun.env),
      sessionPrefix: `wm-native-${ctx.port}-`,
    });
    if (!launch.ok) {
      return errorResponse(launch.message, launch.reason === "not_found" ? 404 : 409);
    }
    return jsonResponse(launch.data);
  }

  function getAttachedSessionId(
    data: TerminalWsData,
    ws: { readyState: number; send: (data: string) => void },
  ): string | null {
    if (data.attached && data.attachId) {
      return data.attachId;
    }

    sendWs(ws, { type: "error", message: "Terminal not attached" });
    return null;
  }

  function makeCallbacks(ws: { send: (data: string) => void; readyState: number }): {
    onData: (data: string) => void;
    onExit: (exitCode: number) => void;
  } {
    return {
      onData: (data: string) => {
        if (ws.readyState <= 1) sendWs(ws, { type: "output", data });
      },
      onExit: (exitCode: number) => {
        if (ws.readyState <= 1) sendWs(ws, { type: "exit", exitCode });
      },
    };
  }

  // --- API handler functions (thin I/O layer, testable by injecting deps) ---

  async function apiGetProject(): Promise<Response> {
    return jsonResponse(await readProjectSnapshot(ctx));
  }

  async function apiGetWorktrees(): Promise<Response> {
    return jsonResponse({ worktrees: (await readWorktrees()).worktrees });
  }

  function resolveWorktreeTerminalSubmitDelayMs(agentName: WorktreeSnapshot["agentName"]): number {
    return resolveAgentTerminalSubmitDelayMs({
      agentId: agentName,
      agent: agentName ? getAgentDefinition(customAgents.list(), agentName) : null,
    });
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

  async function apiAttachAgentsWorktree(id: string): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    const resolved = await resolveAgentsWorktree(ctx, worktreeId);
    if (!resolved.ok) return resolved.response;

    const chatSupport = resolveWorktreeAgentChatSupport(ctx, resolved.worktree, "chat");
    if (!chatSupport.ok) {
      return errorResponse(chatSupport.error, chatSupport.status);
    }

    const result =
      chatSupport.data.provider === "claude"
        ? await claudeConversationService.attachWorktreeConversation(resolved.worktree)
        : await worktreeConversationService.attachWorktreeConversation(resolved.worktree);
    return result.ok
      ? jsonResponse(withClaudeLiveConversation(ctx, result.data))
      : errorResponse(result.error, result.status);
  }

  async function apiGetAgentsWorktreeHistory(id: string): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    const resolved = await resolveAgentsWorktree(ctx, worktreeId);
    if (!resolved.ok) return resolved.response;

    const chatSupport = resolveWorktreeAgentChatSupport(ctx, resolved.worktree, "chat");
    if (!chatSupport.ok) {
      return errorResponse(chatSupport.error, chatSupport.status);
    }

    const result =
      chatSupport.data.provider === "claude"
        ? await claudeConversationService.readWorktreeConversation(resolved.worktree)
        : await worktreeConversationService.readWorktreeConversation(resolved.worktree);
    return result.ok
      ? jsonResponse(withClaudeLiveConversation(ctx, result.data))
      : errorResponse(result.error, result.status);
  }

  async function apiSendAgentsWorktreeMessage(id: string, req: Request): Promise<Response> {
    const { worktreeId } = await resolveRouteWorktree(ctx, id);
    await disarmOneshotIfArmed(ctx, worktreeId, "agents-send-message");
    const parsed = await parseJsonBody(req, AgentsSendMessageRequestSchema);
    if (!parsed.ok) return parsed.response;

    const resolved = await resolveAgentsWorktree(ctx, worktreeId);
    if (!resolved.ok) return resolved.response;
    if (!resolved.worktree.mux) {
      return errorResponse("Open this worktree in the main dashboard before sending messages here", 409);
    }

    const chatSupport = resolveWorktreeAgentChatSupport(ctx, resolved.worktree, "chat");
    if (!chatSupport.ok) {
      return errorResponse(chatSupport.error, chatSupport.status);
    }

    if (chatSupport.data.provider === "codex") {
      const sendResult = await worktreeConversationService.sendWorktreeConversationMessage(
        resolved.worktree,
        parsed.data.text,
      );
      if (!sendResult.ok) {
        return errorResponse(sendResult.error, sendResult.status);
      }
      await setAgentTerminalStale(resolved.worktree, true);
      return jsonResponse(sendResult.data);
    }

    const conversationResult = await claudeConversationService.readWorktreeConversation(resolved.worktree);
    if (!conversationResult.ok) {
      return errorResponse(conversationResult.error, conversationResult.status);
    }

    const streamingResponse = await sendClaudeStreamingMessage({
      worktree: resolved.worktree,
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
    const resolved = await resolveAgentsWorktree(ctx, worktreeId);
    if (!resolved.ok) return resolved.response;
    if (!resolved.worktree.mux) {
      return errorResponse("Open this worktree in the main dashboard before interrupting it here", 409);
    }

    const chatSupport = resolveWorktreeAgentChatSupport(ctx, resolved.worktree, "interrupt");
    if (!chatSupport.ok) {
      return errorResponse(chatSupport.error, chatSupport.status);
    }

    if (chatSupport.data.provider === "codex") {
      const interruptResult = await worktreeConversationService.interruptWorktreeConversation(resolved.worktree);
      if (!interruptResult.ok) {
        return errorResponse(interruptResult.error, interruptResult.status);
      }
      await setAgentTerminalStale(resolved.worktree, true);
      return jsonResponse(interruptResult.data);
    }

    const conversationResult = await claudeConversationService.readWorktreeConversation(resolved.worktree);
    if (!conversationResult.ok) {
      return errorResponse(conversationResult.error, conversationResult.status);
    }
    const activeClaudeInterrupt = claudeConversationStreamService.interrupt(
      conversationResult.data.conversation.conversationId,
    );
    if (activeClaudeInterrupt.ok) {
      await setAgentTerminalStale(resolved.worktree, true);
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

  async function apiRefreshWorktreeAgentTerminal(id: string): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    return busyGuards.withMutatingTab(worktreeId, branch, async () => {
      await lifecycleService.refreshAgentTerminal(worktreeId);
      return jsonResponse({ ok: true });
    });
  }

  async function loadAgentsConversationInitialState(id: string): Promise<
    | {
        ok: true;
        data: AgentsUiWorktreeConversationResponse;
      }
    | {
        ok: false;
        message: string;
      }
  > {
    let worktreeId: string;
    try {
      ({ worktreeId } = await resolveRouteWorktree(ctx, id));
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    const resolved = await resolveAgentsWorktree(ctx, worktreeId);
    if (!resolved.ok) {
      return {
        ok: false,
        message: await readErrorMessage(resolved.response),
      };
    }

    const chatSupport = resolveWorktreeAgentChatSupport(ctx, resolved.worktree, "chat");
    if (!chatSupport.ok) {
      return {
        ok: false,
        message: chatSupport.error,
      };
    }

    const result =
      chatSupport.data.provider === "claude"
        ? await claudeConversationService.readWorktreeConversation(resolved.worktree)
        : await worktreeConversationService.readWorktreeConversation(resolved.worktree);
    return result.ok
      ? { ok: true, data: withClaudeLiveConversation(ctx, result.data) }
      : { ok: false, message: result.error };
  }

  async function readErrorMessage(response: Response): Promise<string> {
    const contentType = response.headers.get("Content-Type") ?? "";
    if (contentType.includes("application/json")) {
      try {
        const body: unknown = await response.json();
        if (isRecord(body) && typeof body.error === "string" && body.error.length > 0) {
          return body.error;
        }
      } catch {
        // Ignore parse failures and fall through to raw text.
      }
    }

    const text = await response.text();
    return text.length > 0 ? text : `HTTP ${response.status}`;
  }

  function nextConversationMessageOrder(messages: AgentsUiConversationMessage[]): number {
    return messages.reduce((order, message) => Math.max(order, message.order + 1), 0);
  }

  async function openAgentsSocket(
    ws: { readyState: number; send: (data: string) => void; close: (code?: number, reason?: string) => void },
    data: AgentsWsData,
  ): Promise<void> {
    let bufferingNotifications = true;
    let socketClosed = false;
    let streamSession: AgentsConversationStreamSession | null = null;
    const bufferedNotifications: CodexAppServerNotification[] = [];
    let unsubscribeClaudeStream: (() => void) | null = null;
    const unsubscribeNotifications = codexAppServerClient.onNotification((notification) => {
      if (bufferingNotifications || !streamSession) {
        bufferedNotifications.push(notification);
        return;
      }

      const notificationThreadId = readAgentsNotificationThreadId(notification);
      if (!notificationThreadId || notificationThreadId !== data.conversationId) return;
      streamSession.handleNotification(notification);
      data.conversationId = streamSession.currentConversationId();
    });
    data.unsubscribe = () => {
      socketClosed = true;
      streamSession?.close();
      unsubscribeNotifications();
      unsubscribeClaudeStream?.();
    };

    const initialState = await loadAgentsConversationInitialState(data.worktreeId);
    if (socketClosed) return;
    if (!initialState.ok) {
      unsubscribeNotifications();
      sendAgentsWs(ws, { type: "error", message: initialState.message });
      ws.close(1011, initialState.message.slice(0, 123));
      return;
    }

    streamSession = new AgentsConversationStreamSession({
      conversationId: initialState.data.conversation.conversationId,
      nextOrder: nextConversationMessageOrder(initialState.data.conversation.messages),
      send: (event) => sendAgentsWs(ws, event),
    });
    data.conversationId = streamSession.currentConversationId();
    if (initialState.data.conversation.provider === "claudeCode") {
      unsubscribeNotifications();
      unsubscribeClaudeStream = claudeConversationStreamService.subscribe(
        initialState.data.conversation.conversationId,
        streamSession,
      );
      return;
    }

    if (initialState.data.conversation.provider !== "codexAppServer") {
      unsubscribeNotifications();
      data.unsubscribe = null;
      return;
    }

    bufferingNotifications = false;

    for (const notification of bufferedNotifications) {
      streamSession.handleNotification(notification);
      data.conversationId = streamSession.currentConversationId();
    }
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

  async function apiListBranches(req: Request): Promise<Response> {
    const parsed = parseQuery(req, AvailableBranchesQuerySchema);
    if (!parsed.ok) return parsed.response;

    const includeRemote = parsed.data.includeRemote === true;
    return jsonResponse({
      branches: await lifecycleService.listAvailableBranches({ includeRemote }),
    });
  }

  async function apiListBaseBranches(): Promise<Response> {
    return jsonResponse({
      branches: await lifecycleService.listBaseBranches(),
    });
  }

  async function apiCreateWorktree(req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, CreateWorktreeRequestSchema);
    if (!parsed.ok) return parsed.response;

    const body = parsed.data;
    const envOverrides = body.envOverrides && Object.keys(body.envOverrides).length > 0 ? body.envOverrides : undefined;
    const branch = body.branch?.trim() ? body.branch.trim() : undefined;
    const baseBranch = body.baseBranch?.trim() ? body.baseBranch.trim() : undefined;
    const prompt = body.prompt?.trim() ? body.prompt.trim() : undefined;
    const profile = body.profile;
    const agent = body.agent;
    const agents = body.agents;
    const mode = body.mode;
    const selectedAgents = resolveSelectedAgentIds({ agent, agents }, config.workspace.defaultAgent);

    if (baseBranch && !isValidBranchName(baseBranch)) {
      return errorResponse("Invalid base branch name", 400);
    }

    if (
      body.worktreeId &&
      (projectRuntime.getWorktree(body.worktreeId) || worktreeCreationTracker.has(body.worktreeId))
    ) {
      return errorResponse(`Worktree already exists: ${body.worktreeId}`, 409);
    }

    if (baseBranch && mode === "existing") {
      return errorResponse("Base branch is only supported for new branches", 400);
    }

    let resolvedBranch = branch;
    let resolvedPrompt = prompt;
    let resolvedMode = mode;

    if (body.fromLinear) {
      // The issue header becomes the prompt context; a linked PR means the branch already exists,
      // even when the caller named it.
      const seedResult = await buildSeedFromLinear({ issueId: body.fromLinear.issueId }, defaultSeedFromLinearDeps);
      if (!seedResult.ok) {
        return errorResponse(`Linear seed lookup failed: ${seedResult.error}`, seedResult.status);
      }
      ({
        branch: resolvedBranch,
        mode: resolvedMode,
        prompt: resolvedPrompt,
      } = applyFromLinearSeed({ branch: resolvedBranch, mode: resolvedMode, prompt: resolvedPrompt }, seedResult.data));
    }

    if (resolvedBranch) {
      const targetBranches = buildCreateWorktreeTargets(
        resolvedBranch,
        selectedAgents.map((agent) => ({ agent })),
      ).map((target) => target.branch);
      for (const targetBranch of targetBranches) {
        ensureCreateTargetNotBusy(ctx, targetBranch);
      }

      if (baseBranch && targetBranches.some((targetBranch) => targetBranch === baseBranch)) {
        return errorResponse("Base branch must differ from branch name", 400);
      }
    }

    const oneshot = normalizeOneshotConfig(body.oneshot);
    log.info(
      `[worktree:add] mode=${mode ?? "new"}${resolvedBranch ? ` branch=${resolvedBranch}` : ""}${baseBranch ? ` base=${baseBranch}` : ""}${profile ? ` profile=${profile}` : ""} agents=${selectedAgents.join(",")}${prompt ? ` prompt="${prompt.slice(0, 80)}"` : ""}${oneshot ? " oneshot=armed" : ""}`,
    );
    const startedAt = Date.now();
    const result = await lifecycleService.createWorktrees({
      mode: resolvedMode,
      branch: resolvedBranch,
      baseBranch,
      prompt: resolvedPrompt,
      profile,
      ...(agents && agents.length > 0 ? { agents } : { agent }),
      envOverrides,
      ...(body.source ? { source: body.source } : {}),
      ...(oneshot ? { oneshot } : {}),
      ...(body.worktreeId ? { worktreeId: body.worktreeId } : {}),
    });
    log.info(
      `[worktree:add] done branches=${result.worktrees.map((worktree) => worktree.branch).join(",")} ms=${Date.now() - startedAt}`,
    );
    return jsonResponse(
      {
        worktrees: result.worktrees.map((worktree) => ({
          ...worktree,
          tmux: buildWorktreeTmuxTarget(PROJECT_DIR, worktree.branch),
        })),
      },
      201,
    );
  }

  async function apiDeleteWorktree(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    const parsed = await parseOptionalJsonBody(req, RemoveWorktreeRequestSchema);
    if (!parsed.ok) return parsed.response;
    const { force = false, keepBranch = false } = parsed.data;
    return busyGuards.withRemoving(worktreeId, branch, async () => {
      log.info(`[worktree:rm] branch=${branch} worktreeId=${worktreeId} force=${force} keepBranch=${keepBranch}`);
      const startedAt = Date.now();
      const { branchDeleted } = await lifecycleService.removeWorktree(worktreeId, { force, keepBranch });
      log.info(`[worktree:rm] done branch=${branch} ms=${Date.now() - startedAt}`);
      return jsonResponse({ ok: true, branchDeleted });
    });
  }

  async function apiOpenWorktree(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, OpenWorktreeRequestSchema);
    if (!parsed.ok) return parsed.response;
    const prompt = parsed.data.prompt?.trim() ? parsed.data.prompt.trim() : undefined;
    const oneshot = normalizeOneshotConfig(parsed.data.oneshot);
    log.info(
      `[worktree:open] branch=${branch}${prompt ? ` prompt="${prompt.slice(0, 80)}"` : ""}${oneshot ? " oneshot=armed" : ""}`,
    );
    // Intentionally NOT disarming here: opening a closed session is "let me peek
    // at the agent's progress", not "I'm taking over". The actual interaction
    // (terminal input, chat send, upload, etc.) is what fires disarm.
    const tmuxTarget = await openGuardedWorktree(ctx, worktreeId, branch, { prompt, ...(oneshot ? { oneshot } : {}) });
    // Drop the previous run's outcome before answering, so a resumed run is not
    // reported as already finished by a snapshot read before the next reconcile.
    if (oneshot && projectRuntime.getWorktree(worktreeId)) projectRuntime.setOneshot(worktreeId, oneshot, null);
    return jsonResponse({ ok: true, tmux: tmuxTarget });
  }

  async function apiPruneWorktrees(req: Request): Promise<Response> {
    const parsed = await parseJsonBody(req, PruneWorktreesRequestSchema);
    if (!parsed.ok) return parsed.response;
    const dryRun = parsed.data.dryRun === true;
    log.info(
      `[worktree:prune]${dryRun ? " dryRun=true" : ""}${parsed.data.branches ? ` confirmed=${parsed.data.branches.join(",")}` : ""}`,
    );
    const startedAt = Date.now();
    const result = await lifecycleService.pruneWorktrees({
      dryRun,
      ...(parsed.data.branches ? { branches: parsed.data.branches } : {}),
      skip: (worktreeId) => busyGuards.isBusy(worktreeId),
      guardRemoval: (worktreeId, branch, remove) => busyGuards.withRemoving(worktreeId, branch, remove),
    });
    log.info(
      `[worktree:prune] done branches=${result.removedBranches.join(",")} skipped=${result.skipped.length} failed=${result.failed.length} ms=${Date.now() - startedAt}`,
    );
    return jsonResponse({ branches: result.removedBranches, skipped: result.skipped, failed: result.failed });
  }

  async function apiCloseWorktree(id: string): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    log.info(`[worktree:close] branch=${branch}`);
    const startedAt = Date.now();
    await disarmOneshotIfArmed(ctx, worktreeId, "close-worktree");
    await lifecycleService.closeWorktree(worktreeId);
    log.info(`[worktree:close] done branch=${branch} ms=${Date.now() - startedAt}`);
    return jsonResponse({ ok: true });
  }

  async function apiSetWorktreeArchived(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, SetWorktreeArchivedRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    log.info(`[worktree:archive] branch=${branch} archived=${body.archived}`);
    const startedAt = Date.now();
    await disarmOneshotIfArmed(ctx, worktreeId, "archive-worktree");
    await lifecycleService.setWorktreeArchived(worktreeId, body.archived);
    log.info(`[worktree:archive] done branch=${branch} archived=${body.archived} ms=${Date.now() - startedAt}`);
    return jsonResponse({ ok: true, archived: body.archived });
  }

  async function apiCreateWorktreeTab(id: string): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    return busyGuards.withMutatingTab(worktreeId, branch, async () => {
      log.info(`[worktree:tab:create] branch=${branch}`);
      const result = await lifecycleService.createWorktreeTab(worktreeId);
      return jsonResponse({ tab: result.tab }, 201);
    });
  }

  async function apiSelectWorktreeTab(id: string, tabId: string): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    return busyGuards.withMutatingTab(worktreeId, branch, async () => {
      log.info(`[worktree:tab:select] branch=${branch} tab=${tabId}`);
      await lifecycleService.selectWorktreeTab(worktreeId, tabId);
      return jsonResponse({ ok: true });
    });
  }

  async function apiDeleteWorktreeTab(id: string, tabId: string): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    return busyGuards.withMutatingTab(worktreeId, branch, async () => {
      log.info(`[worktree:tab:delete] branch=${branch} tab=${tabId}`);
      await lifecycleService.deleteWorktreeTab(worktreeId, tabId);
      return jsonResponse({ ok: true });
    });
  }

  async function apiSetWorktreeLabel(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, SetWorktreeLabelRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    log.info(`[worktree:label] branch=${branch} label=${body.label ? JSON.stringify(body.label) : "null"}`);
    const startedAt = Date.now();
    const result = await lifecycleService.setWorktreeLabel(worktreeId, body.label);
    log.info(
      `[worktree:label] done branch=${branch} label=${result.label ? JSON.stringify(result.label) : "null"} ms=${Date.now() - startedAt}`,
    );
    return jsonResponse({ ok: true, label: result.label });
  }

  async function apiSetWorktreeProfile(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveIdleRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, SetWorktreeProfileRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    log.info(`[worktree:profile] branch=${branch} profile=${body.profile}`);
    const startedAt = Date.now();
    const result = await lifecycleService.setWorktreeProfile(worktreeId, body.profile);
    log.info(
      `[worktree:profile] done branch=${branch} profile=${result.profile} restarted=${result.restarted} ms=${Date.now() - startedAt}`,
    );
    return jsonResponse({ ok: true, profile: result.profile, restarted: result.restarted });
  }

  async function apiSendPrompt(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    const parsed = await parseJsonBody(req, SendWorktreePromptRequestSchema);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const text = body.text;
    const preamble = body.preamble;
    log.info(`[worktree:send] branch=${branch} text="${text.slice(0, 80)}"`);
    await disarmOneshotIfArmed(ctx, worktreeId, "send-prompt");
    const terminalWorktree = await resolveTerminalWorktree(ctx, worktreeId);
    const submitDelayMs = resolveWorktreeTerminalSubmitDelayMs(terminalWorktree.agentName);
    const result = await sendTerminalPrompt(
      terminalWorktree.worktreeId,
      terminalWorktree.attachTarget,
      text,
      0,
      preamble,
      submitDelayMs,
    );
    if (!result.ok) return errorResponse(result.error, 503);
    return jsonResponse({ ok: true });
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

  const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
  const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

  function sanitizeFilename(name: string): string {
    // Strip directory components, replace unsafe chars
    const base = name.split("/").pop()?.split("\\").pop() ?? "upload";
    return base.replace(/[^a-zA-Z0-9._-]/g, "_") || "upload";
  }

  async function apiUploadFiles(id: string, req: Request): Promise<Response> {
    const { worktreeId, branch } = await resolveRouteWorktree(ctx, id);
    await disarmOneshotIfArmed(ctx, worktreeId, "upload-files");

    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      return errorResponse("Invalid multipart form data", 400);
    }

    const entries = formData.getAll("files");
    if (entries.length === 0) return errorResponse("No files provided", 400);

    const uploadDir = `/tmp/webmux-uploads/${worktreeId}`;
    mkdirSync(uploadDir, { recursive: true });

    const results: Array<{ path: string }> = [];
    for (const entry of entries) {
      if (!(entry instanceof File)) continue;
      if (!ALLOWED_IMAGE_TYPES.has(entry.type)) {
        return errorResponse(`Unsupported file type: ${entry.type}`, 400);
      }
      if (entry.size > MAX_FILE_SIZE) {
        return errorResponse(`File too large: ${entry.name} (max 10MB)`, 400);
      }
      const safeName = `${Date.now()}_${sanitizeFilename(entry.name)}`;
      const destPath = join(uploadDir, safeName);
      if (!resolve(destPath).startsWith(uploadDir + "/")) {
        return errorResponse("Invalid filename", 400);
      }
      await Bun.write(destPath, entry);
      results.push({ path: destPath });
    }

    log.info(`[upload] branch=${branch} files=${results.length}`);
    return jsonResponse({ files: results });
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

  const routes: ProjectRoutes = {
    [projectApiPaths.streamAgentsWorktreeConversation]: (req, server) => {
      const parsed = parseParams(req.params, WorktreeIdParamsSchema);
      if (!parsed.ok) return parsed.response;
      const worktreeId = parsed.data.id;
      return server.upgrade(req, {
        data: { kind: "agents", prefix: instancePrefix, worktreeId, conversationId: null, unsubscribe: null },
      })
        ? undefined
        : new Response("WebSocket upgrade failed", { status: 400 });
    },

    [projectApiPaths.streamTerminal]: (req, server) => {
      const parsed = parseParams(req.params, WorktreeIdParamsSchema);
      if (!parsed.ok) return parsed.response;
      const worktreeId = parsed.data.id;
      return server.upgrade(req, {
        data: {
          kind: "terminal",
          prefix: instancePrefix,
          worktreeId,
          attachId: null,
          attached: false,
          pendingSize: null,
        },
      })
        ? undefined
        : new Response("WebSocket upgrade failed", { status: 400 });
    },

    [projectApiPaths.fetchConfig]: {
      GET: () => jsonResponse(getFrontendConfig()),
    },

    [projectApiPaths.fetchAvailableBranches]: {
      GET: route("GET", projectApiPaths.fetchAvailableBranches, (req) => apiListBranches(req)),
    },

    [projectApiPaths.fetchBaseBranches]: {
      GET: route("GET", projectApiPaths.fetchBaseBranches, () => apiListBaseBranches()),
    },

    [projectApiPaths.fetchProject]: {
      GET: route("GET", projectApiPaths.fetchProject, () => apiGetProject()),
    },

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

    [projectApiPaths.fetchWorktrees]: {
      GET: route("GET", projectApiPaths.fetchWorktrees, () => apiGetWorktrees()),
      POST: route("POST", projectApiPaths.createWorktree, (req) => apiCreateWorktree(req)),
    },

    [projectApiPaths.pruneWorktrees]: {
      POST: route("POST", projectApiPaths.pruneWorktrees, (req) => apiPruneWorktrees(req)),
    },

    [projectApiPaths.removeWorktree]: {
      DELETE: worktreeRoute("DELETE", projectApiPaths.removeWorktree, (id, req) => apiDeleteWorktree(id, req)),
    },

    [projectApiPaths.openWorktree]: {
      POST: worktreeRoute("POST", projectApiPaths.openWorktree, (id, req) => apiOpenWorktree(id, req)),
    },

    [projectApiPaths.fetchNativeTerminalLaunch]: {
      GET: worktreeRoute("GET", projectApiPaths.fetchNativeTerminalLaunch, (id) => apiGetNativeTerminalLaunch(id)),
    },

    [projectApiPaths.closeWorktree]: {
      POST: worktreeRoute("POST", projectApiPaths.closeWorktree, (id) => apiCloseWorktree(id)),
    },

    [projectApiPaths.refreshWorktreeAgentTerminal]: {
      POST: worktreeRoute("POST", projectApiPaths.refreshWorktreeAgentTerminal, (id) =>
        apiRefreshWorktreeAgentTerminal(id),
      ),
    },

    [projectApiPaths.setWorktreeArchived]: {
      PUT: worktreeRoute("PUT", projectApiPaths.setWorktreeArchived, (id, req) => apiSetWorktreeArchived(id, req)),
    },

    [projectApiPaths.setWorktreeLabel]: {
      PUT: worktreeRoute("PUT", projectApiPaths.setWorktreeLabel, (id, req) => apiSetWorktreeLabel(id, req)),
    },

    [projectApiPaths.setWorktreeProfile]: {
      PUT: worktreeRoute("PUT", projectApiPaths.setWorktreeProfile, (id, req) => apiSetWorktreeProfile(id, req)),
    },

    [projectApiPaths.sendWorktreePrompt]: {
      POST: worktreeRoute("POST", projectApiPaths.sendWorktreePrompt, (id, req) => apiSendPrompt(id, req)),
    },

    [projectApiPaths.uploadWorktreeFiles]: {
      POST: worktreeRoute("POST", projectApiPaths.uploadWorktreeFiles, (id, req) => apiUploadFiles(id, req)),
    },

    [projectApiPaths.createWorktreeTab]: {
      POST: worktreeRoute("POST", projectApiPaths.createWorktreeTab, (id) => apiCreateWorktreeTab(id)),
    },

    [projectApiPaths.selectWorktreeTab]: {
      POST: paramsRoute("POST", projectApiPaths.selectWorktreeTab, WorktreeTabParamsSchema, ({ id, tabId }) =>
        apiSelectWorktreeTab(id, tabId),
      ),
    },

    [projectApiPaths.deleteWorktreeTab]: {
      DELETE: paramsRoute("DELETE", projectApiPaths.deleteWorktreeTab, WorktreeTabParamsSchema, ({ id, tabId }) =>
        apiDeleteWorktreeTab(id, tabId),
      ),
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

  const wsHandlers: WsHandlers = {
    open(ws) {
      const data = ws.data;
      if (data.kind === "terminal") {
        log.debug(`[ws] open worktreeId=${data.worktreeId}`);
        return;
      }

      log.debug(`[ws:agents] open worktreeId=${data.worktreeId}`);
      void openAgentsSocket(ws, data);
    },

    async message(ws, message) {
      const data = ws.data;
      if (data.kind === "agents") {
        log.debug(`[ws:agents] ignoring inbound message worktreeId=${data.worktreeId}`);
        return;
      }

      const msg = parseWsMessage(message);
      if (!msg) {
        sendWs(ws, { type: "error", message: "malformed message" });
        return;
      }
      const { worktreeId } = data;

      switch (msg.type) {
        case "input": {
          const attachId = getAttachedSessionId(data, ws);
          if (!attachId) return;
          // Cheap path: in-memory check first — disk read + write only when
          // actually armed. Survives a re-arm on the same WS (no stale cache).
          if (projectRuntime.getWorktree(worktreeId)?.oneshot) {
            void disarmOneshotIfArmed(ctx, worktreeId, "terminal-ws-input");
          }
          write(attachId, msg.data);
          break;
        }
        case "sendKeys": {
          const attachId = getAttachedSessionId(data, ws);
          if (!attachId) return;
          if (projectRuntime.getWorktree(worktreeId)?.oneshot) {
            void disarmOneshotIfArmed(ctx, worktreeId, "terminal-ws-send-keys");
          }
          await sendKeys(attachId, msg.hexBytes);
          break;
        }
        case "selectPane":
          {
            const attachId = getAttachedSessionId(data, ws);
            if (!attachId) return;
            log.debug(`[ws] selectPane pane=${msg.pane} worktreeId=${worktreeId} attachId=${attachId}`);
            await selectPane(attachId, msg.pane);
          }
          break;
        case "resize": {
          const plan = planTerminalResize(data);
          if (plan.kind === "defer") {
            data.pendingSize = { cols: msg.cols, rows: msg.rows };
            break;
          }
          if (plan.kind === "resize") {
            await resize(plan.attachId, msg.cols, msg.rows);
            break;
          }
          {
            // First resize = client reporting actual dimensions. Attach now.
            data.attached = true;
            log.debug(`[ws] first resize (attaching) worktreeId=${worktreeId} cols=${msg.cols} rows=${msg.rows}`);
            try {
              if (msg.initialPane !== undefined) {
                log.debug(`[ws] initialPane=${msg.initialPane} worktreeId=${worktreeId}`);
              }
              const terminalWorktree = await resolveTerminalWorktree(ctx, worktreeId);
              const attachId = `${terminalWorktree.worktreeId}:${randomUUID()}`;
              data.attachId = attachId;
              await attach(attachId, terminalWorktree.attachTarget, msg.cols, msg.rows, msg.initialPane);
              if (ws.readyState > 1) {
                // The client left while the attach was resolving: its close handler saw no attachId.
                await detach(attachId);
                break;
              }
              if (data.pendingSize) {
                const { cols, rows } = data.pendingSize;
                data.pendingSize = null;
                await resize(attachId, cols, rows);
              }
              const { onData, onExit } = makeCallbacks(ws);
              setCallbacks(attachId, onData, onExit);
              sendWs(ws, { type: "attached" });
              const scrollback = getScrollback(attachId);
              log.debug(
                `[ws] attached worktreeId=${worktreeId} attachId=${attachId} scrollback=${scrollback.length} bytes`,
              );
              if (scrollback.length > 0) {
                sendWs(ws, { type: "scrollback", data: scrollback });
              }
            } catch (err: unknown) {
              const errMsg = err instanceof Error ? err.message : String(err);
              data.attached = false;
              data.attachId = null;
              log.error(`[ws] attach failed worktreeId=${worktreeId}: ${errMsg}`);
              sendWs(ws, { type: "error", message: errMsg });
              ws.close(1011, errMsg.slice(0, 123)); // 1011 = Internal Error
            }
          }
          break;
        }
      }
    },

    async close(ws, code, reason) {
      const data = ws.data;
      if (data.kind === "agents") {
        log.debug(`[ws:agents] close worktreeId=${data.worktreeId} code=${code} reason=${reason}`);
        data.unsubscribe?.();
        data.unsubscribe = null;
        return;
      }

      log.debug(
        `[ws] close code=${code} reason=${reason} attached=${data.attached} worktreeId=${data.worktreeId} attachId=${data.attachId}`,
      );
      if (data.attachId) {
        clearCallbacks(data.attachId);
        await detach(data.attachId);
      }
    },
  };

  async function readWorktrees(
    reconcileOptions: ReconcileOptions = {},
  ): Promise<Pick<ProjectSnapshot, "worktrees" | "pendingCreations">> {
    const snapshot = await readProjectSnapshot(ctx, reconcileOptions);
    return { worktrees: snapshot.worktrees, pendingCreations: snapshot.pendingCreations };
  }

  return {
    prefix: instancePrefix,
    routes,
    wsHandlers,
    readWorktrees,
    startLight: background.start,
    stopLight: background.stop,
  };
}
