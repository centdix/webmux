import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import type { BunRequest, Server, ServerWebSocket, WebSocketHandler } from "bun";
import { networkInterfaces } from "node:os";
import pkg from "../../package.json";
import {
  AgentIdParamsSchema,
  AgentsSendMessageRequestSchema,
  hubApiPaths,
  projectApiPaths,
  AllProjectWorktreesQuerySchema,
  AvailableBranchesQuerySchema,
  CreateLinearIssueRequestSchema,
  CreateWorktreeRequestSchema,
  LinearDuplicateCheckRequestSchema,
  NotificationIdParamsSchema,
  type OneshotConfig,
  OpenWorktreeRequestSchema,
  PostWorktreeToLinearRequestSchema,
  type PostWorktreeToLinearTarget,
  PruneWorktreesRequestSchema,
  PullMainRequestSchema,
  RegisterWorktreeArtifactRequestSchema,
  RegisterWorktreePortRequestSchema,
  RunIdParamsSchema,
  SendWorktreePromptRequestSchema,
  SetWorktreeArchivedRequestSchema,
  SetWorktreeLabelRequestSchema,
  SetWorktreeProfileRequestSchema,
  ToggleEnabledRequestSchema,
  type TmuxTarget,
  UpsertCustomAgentRequestSchema,
  WorktreeIdParamsSchema,
  WorktreeArtifactParamsSchema,
  WorktreePortParamsSchema,
  WorktreeTabParamsSchema,
} from "@webmux/api-contract";
import { log } from "./lib/log";
import { serveUnmatchedRequest } from "./services/static-frontend-service";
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
  cleanupStaleSessions,
  sendPrompt as sendTerminalPrompt,
  type TerminalAttachTarget,
} from "./adapters/terminal";
import { loadControlToken } from "./adapters/control-token";
import { buildWorktreeTmuxTarget } from "./adapters/tmux";
import { readWorktreeMeta, writeWorktreeMeta } from "./adapters/fs";
import { ClaudeCliClient } from "./adapters/claude-cli";
import { CodexAppServerClient, type CodexAppServerNotification } from "./adapters/codex-app-server";
import {
  getDefaultProfileName,
  persistLocalGitHubConfig,
  persistLocalLinearConfig,
  projectRoot,
  type ProjectConfig,
} from "./adapters/config";
import { jsonResponse, errorResponse } from "./lib/http";
import { which } from "./lib/shell";
import {
  buildInitAgentCommand,
  buildInitPromptSpec,
  buildStarterTemplate,
  detectInitProjectContext,
  runInitAgentCommand,
  type InitAgent,
} from "./services/init-authoring";
import {
  ProjectInitTracker,
  runProjectInit,
  type ProjectInitDeps,
} from "./services/project-init-service";
import { isRecord, isStringArray } from "./lib/type-guards";
import { parseJsonBody, parseParams, parseQuery } from "./api-validation";
import { DashboardActivityTracker, FOCUSED_PR_SYNC_INTERVAL_MS } from "./services/dashboard-activity";
import { NotificationHub } from "./services/notification-hub-service";
import { buildArchivedWorktreePathSet, normalizeArchivePath } from "./services/archive-service";
import { resolveAgentChatSupport, resolveAgentTerminalSubmitDelayMs } from "./services/agent-chat-service";
import { validateCustomAgentInput } from "./services/agent-validation-service";
import { getAgentDefinition, listAgentSummaries } from "./services/agent-registry";
import { loadCustomAgentsStore, type CustomAgentsResult } from "./services/custom-agents-store";
import {
  attachToIssue,
  branchMatchesIssue,
  buildLinearIssuesResponse,
  buildLinearPickupMarkdown,
  createIssueComment,
  createLinearIssue,
  fetchAssignedIssues,
  fetchIssueWithAttachments,
  createTeamLinearIssue,
  fetchTeamByKey,
  uploadAttachmentFile,
} from "./services/linear-service";
import { checkLinearDuplicate, resolveLinearTicketTitle } from "./services/linear-title-service";
import {
  buildSeedFromLinear,
  defaultSeedFromLinearDeps,
  exportConversationToLinear,
  type ExportConversationDependencies,
  type ExportConversationInput,
} from "./services/conversation-export-service";
import { buildCreateWorktreeTargets, LifecycleError } from "./services/lifecycle-service";
import { buildNativeTerminalLaunch, buildNativeTerminalTmuxCommand } from "./services/native-terminal-service";
import {
  createPrSyncState,
  fetchBranchPrStates,
  linkOpenedPr,
  startAutoRemoveMonitor,
  startPrMonitor,
  syncPrStatus,
} from "./services/pr-service";
import {
  startLinearAutoCreateMonitor,
  releaseLinearIssueClaims,
  resetLinearAutoCreateState,
  LINEAR_AUTO_CREATE_POLL_INTERVAL_MS,
} from "./services/linear-auto-create-service";
import { startOneshotWatcher } from "./services/oneshot-watcher-service";
import { runAutoRemove, type AutoRemoveDependencies } from "./services/auto-remove-service";
import { pullMainBranch, forcePullMainBranch, startAutoPullMonitor } from "./services/auto-pull-service";
import {
  readOpenSessionsSnapshot,
  restoreOpenSessions,
  startSessionSnapshotMonitor,
} from "./services/session-restore-service";
import {
  AgentsConversationStreamSession,
  readAgentsNotificationThreadId,
} from "./services/agents-ui-stream-service";
import { classifyAgentsTerminalWorktreeError } from "./services/agents-ui-action-service";
import { buildProjectSnapshot } from "./services/snapshot-service";
import { hubReconcileOptions, listAllProjectWorktrees } from "./services/all-projects-worktrees-service";
import type { ReconcileOptions } from "./services/reconciliation-service";
import { WorktreeBusyGuards } from "./services/worktree-busy-guards";
import { resolveRouteWorktree as resolveRouteWorktreeWith } from "./services/worktree-route-resolver";
import { planTerminalResize, type TerminalSize } from "./services/terminal-resize-plan";
import {
  ClaudeConversationService,
  isPendingClaudeConversationId,
} from "./services/claude-conversation-service";
import {
  buildClaudeStreamingLaunchContext,
  type ClaudeStreamingLaunchContext,
} from "./services/claude-streaming-launch-service";
import { ClaudeConversationStreamService } from "./services/claude-conversation-stream-service";
import {
  WorktreeConversationService,
  resolveCodexAppServerLaunchContext,
} from "./services/worktree-conversation-service";
import { parseRuntimeEvent } from "./domain/events";
import type {
  AgentsUiConversationEvent,
  AgentsUiConversationMessage,
  AgentsUiWorktreeConversationResponse,
} from "./domain/agents-ui";
import type { ManagedWorktreeRuntimeState, OneshotMeta, ProjectSnapshot, WorktreeSnapshot } from "./domain/model";
import { isValidBranchName } from "./domain/policies";
import { assembleServeRoutes } from "./domain/project-routes";
import { createPortRegistrationService, createWebmuxRuntime, type WebmuxRuntime } from "./runtime";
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
import { createInstanceRegistry } from "./adapters/instance-registry";
import { createProjectsRegistry } from "./adapters/projects-registry";
import { ProjectManager, type ManagedProject, type ProjectLoopController } from "./services/project-manager";
import { startSerializedInterval } from "./lib/async";

const PORT = parseInt(Bun.env.PORT || "5111", 10);
/** Process-wide: one registry across every served project, so a port handed to
 *  one worktree is never handed to another. */
const portRegistrationService = createPortRegistrationService();
portRegistrationService.restartTtls();
/** Process-wide: the machine-wide custom agents, shared by every served project. */
const customAgentsStore = loadCustomAgentsStore();
const STATIC_DIR = Bun.env.WEBMUX_STATIC_DIR || "";
/** Process-wide: Linear issue ID → projectRoot of the project whose
 *  auto-create claimed it, so an issue matching several projects gets one
 *  worktree. */
const linearClaimedIssues = new Map<string, string>();
/** Strict check: is `dir` itself inside a git work tree? Unlike
 *  git.resolveRepoRoot it never scans child directories, so a non-repo path is
 *  rejected rather than silently resolving to an unrelated nested repo. */
function isGitRepo(dir: string): boolean {
  try {
    const result = Bun.spawnSync(["git", "rev-parse", "--is-inside-work-tree"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

// --- WebSocket protocol data (module-level: the global WS dispatcher routes
//     each connection to its project by `prefix`) ---
interface TerminalWsData {
  kind: "terminal";
  prefix: string;
  worktreeId: string;
  attachId: string | null;
  attached: boolean;
  /** Latest size a client reported while its attach was still resolving. */
  pendingSize: TerminalSize | null;
}

interface AgentsWsData {
  kind: "agents";
  prefix: string;
  worktreeId: string;
  conversationId: string | null;
  unsubscribe: (() => void) | null;
}

type WsData = TerminalWsData | AgentsWsData;

// --- Per-project route + WebSocket handler types (module-level: the single
//     global server routes HTTP by URL prefix and WS by `ws.data.prefix`) ---
type RouteHandler = (req: BunRequest, server: Server<WsData>) => Response | Promise<Response | undefined> | undefined;
type RouteEntry = RouteHandler | { [method: string]: RouteHandler };
type ProjectRoutes = Record<string, RouteEntry>;

interface WsHandlers {
  open(ws: ServerWebSocket<WsData>): void;
  message(ws: ServerWebSocket<WsData>, message: string | Buffer): void | Promise<void>;
  close(ws: ServerWebSocket<WsData>, code: number, reason: string): void | Promise<void>;
}

/** Everything a single project exposes: its (unprefixed) route map, WebSocket
 *  handlers, and the light background-loop controls. Built by `createProjectApp`
 *  and bound to exactly one `WebmuxRuntime`. The global server mounts each
 *  route key under `/api/projects/${prefix}` and dispatches WS by `ws.data.prefix`. */
interface ProjectApp {
  prefix: string;
  routes: ProjectRoutes;
  wsHandlers: WsHandlers;
  readWorktrees(reconcileOptions?: ReconcileOptions): Promise<Pick<ProjectSnapshot, "worktrees" | "pendingCreations">>;
  startLight(): void;
  stopLight(): void;
}

function createProjectApp(runtime: WebmuxRuntime, instancePrefix: string): ProjectApp {
const PROJECT_DIR = runtime.projectDir;
const config: ProjectConfig = runtime.config;
const customAgents = runtime.customAgents;
const git = runtime.git;
const archiveStateService = runtime.archiveStateService;
const prSyncState = createPrSyncState();
const tmux = runtime.tmux;
const projectRuntime = runtime.projectRuntime;
const worktreeCreationTracker = runtime.worktreeCreationTracker;
const runtimeNotifications = runtime.runtimeNotifications;
const reconciliationService = runtime.reconciliationService;
const codexAppServerClient = new CodexAppServerClient({
  clientName: "webmux-agents",
  clientVersion: "0.0.0",
});
const claudeCliClient = new ClaudeCliClient();
const worktreeConversationService = new WorktreeConversationService({
  appServer: codexAppServerClient,
  git,
  resolveLaunchContext: ({ worktree, meta }) =>
    resolveCodexAppServerLaunchContext({
      worktree,
      meta,
      profile: config.profiles[meta.profile],
    }),
});
const claudeConversationService = new ClaudeConversationService({
  claude: claudeCliClient,
  git,
});
const claudeConversationStreamService = new ClaudeConversationStreamService({
  claude: claudeCliClient,
});
const busyGuards = new WorktreeBusyGuards((worktreeId) => worktreeCreationTracker.has(worktreeId));
const lifecycleService = runtime.lifecycleService;
let linearAutoCreateEnabled = config.integrations.linear.autoCreateWorktrees;
let stopLinearAutoCreate: (() => void) | null = null;
const linearAutoCreateState = {
  claimedIssues: linearClaimedIssues,
  failedIssueIds: new Set<string>(),
  projectRoot: PROJECT_DIR,
};
let autoRemoveOnMergeEnabled = config.integrations.github.autoRemoveOnMerge;
let stopPrMonitor: (() => void) | null = null;
let stopAutoRemoveMonitor: (() => void) | null = null;
let stopOneshotWatcher: (() => void) | null = null;
let stopAutoPullMonitor: (() => void) | null = null;
let stopSessionSnapshot: (() => void) | null = null;

/** Create a worktree in oneshot mode for the given Linear issue and arm the
 *  server-side watcher to post results back + close the session when done. Returns
 *  the resolved working branch — the seed may pick `attachmentPayload.branch ??
 *  pr.branch ?? issue.branchName`, so the caller (e.g. the pickup-comment poster)
 *  must use this value, not `issue.branchName`. */
async function runOneshotForIssue(issueId: string): Promise<{ branch: string }> {
  const seed = await buildSeedFromLinear({ issueId }, defaultSeedFromLinearDeps);
  if (!seed.ok) {
    throw new Error(`Linear seed failed for ${issueId}: ${seed.error}`);
  }

  const branch = seed.data.branch;
  if (!branch) {
    throw new Error(`Linear seed for ${issueId} did not resolve to a branch`);
  }
  const mode = seed.data.source !== "none" ? "existing" : "new";
  const prompt = seed.data.conversationMarkdown?.trim() ?? "";

  await lifecycleService.createWorktree({
    mode,
    branch,
    ...(prompt ? { prompt } : {}),
    source: "oneshot",
    oneshot: {
      autoCloseOnDone: true,
      postToLinearOnDone: { kind: "issue", issueId },
    },
  });
  return { branch };
}

/** Safe to call multiple times — the guard prevents duplicate monitors. */
function startLinearAutoCreate(): void {
  if (stopLinearAutoCreate) return;
  const watchTeamKeys = config.integrations.linear.watchTeams;
  const pollIntervalMsEnv = parseInt(Bun.env.LINEAR_AUTO_CREATE_POLL_INTERVAL_MS ?? "", 10);
  const pollIntervalMs =
    Number.isFinite(pollIntervalMsEnv) && pollIntervalMsEnv > 0
      ? pollIntervalMsEnv
      : LINEAR_AUTO_CREATE_POLL_INTERVAL_MS;
  stopLinearAutoCreate = startLinearAutoCreateMonitor(
    {
      lifecycleService,
      git,
      ...linearAutoCreateState,
      runOneshotForIssue,
      onOneshotPickedUp: postLinearOneshotPickupComment,
      ...(watchTeamKeys && watchTeamKeys.length > 0 ? { watchTeamKeys } : {}),
    },
    { pollIntervalMs },
  );
}

/** Post the structured pickup comment on the Linear issue when the auto-create watcher
 *  picks up a `webmux_oneshot` issue, so external automation can see the autonomous run
 *  started. `branch` is the *actual* working branch (which can differ from
 *  `issue.branchName` — see `runOneshotForIssue`). Failures are logged and swallowed —
 *  pickup itself must not depend on this. Markdown is built by the pure
 *  `buildLinearPickupMarkdown` in `linear-service.ts` so the grep-able prefix has a
 *  unit-test contract. */
async function postLinearOneshotPickupComment(input: {
  issue: { id: string; identifier: string };
  branch: string;
}): Promise<void> {
  const body = buildLinearPickupMarkdown({
    branch: input.branch,
    pickedUpAt: new Date(),
  });
  const result = await createIssueComment({ issueId: input.issue.id, body });
  if (!result.ok) {
    log.warn(`[linear-auto-create] failed to post pickup comment for ${input.issue.identifier}: ${result.error}`);
    return;
  }
  log.info(`[linear-auto-create] posted pickup comment for ${input.issue.identifier}: ${result.data.url}`);
}

/** Map the wire-side `OneshotConfig` (all-optional fields) to the persisted
 *  `OneshotMeta` shape (autoCloseOnDone has a definite boolean). Default is
 *  `true` — callers must opt out explicitly. */
function normalizeOneshotConfig(input: OneshotConfig | undefined): OneshotMeta | undefined {
  if (!input) return undefined;
  return {
    autoCloseOnDone: input.autoCloseOnDone ?? true,
    ...(input.postToLinearOnDone ? { postToLinearOnDone: input.postToLinearOnDone } : {}),
  };
}

/** Clear the worktree's oneshot watch state, if armed. Called from every
 *  user-interaction endpoint so any browser action ("the human took over")
 *  short-circuits the server-side auto-close + Linear post-back. Also updates
 *  the in-memory runtime state so the next snapshot reflects the disarm without
 *  waiting for a reconciliation pass — the CLI relies on that for its
 *  user-took-over exit path. */
async function disarmOneshotIfArmed(worktreeId: string, reason: string): Promise<void> {
  try {
    const disarmed = await lifecycleService.disarmOneshot(worktreeId);
    if (!disarmed) return;
    log.info(`[oneshot-watcher] ${worktreeId}: disarmed by ${reason}`);
    if (projectRuntime.getWorktree(worktreeId)) projectRuntime.setOneshot(worktreeId, null);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    log.warn(`[oneshot-watcher] disarm failed for ${worktreeId} (${reason}): ${msg}`);
  }
}

function stopLinearAutoCreateMonitor(): void {
  if (stopLinearAutoCreate) {
    stopLinearAutoCreate();
    stopLinearAutoCreate = null;
  }
}

const autoRemoveDeps: AutoRemoveDependencies = {
  lifecycleService,
  git,
  projectRoot: PROJECT_DIR,
  notifications: runtimeNotifications,
  guards: busyGuards,
  getBranchPrStates: () =>
    fetchBranchPrStates(config.integrations.github.linkedRepos, PROJECT_DIR, prSyncState),
};

function getFrontendConfig(): {
  name: string;
  profiles: Array<{ name: string; systemPrompt?: string }>;
  agents: ReturnType<typeof listAgentSummaries>;
  defaultProfileName: string;
  defaultAgentId: ProjectConfig["workspace"]["defaultAgent"];
  autoName: boolean;
  linearCreateTicketOption: boolean;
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
    linearCreateTicketOption: config.integrations.linear.enabled && config.integrations.linear.createTicketOption,
    startupEnvs: config.startupEnvs,
    linkedRepos: config.integrations.github.linkedRepos.map((lr) => ({
      alias: lr.alias,
      ...(lr.dir ? { dir: resolve(PROJECT_DIR, lr.dir) } : {}),
    })),
    linearAutoCreateWorktrees: linearAutoCreateEnabled,
    autoRemoveOnMerge: autoRemoveOnMergeEnabled,
    projectDir: PROJECT_DIR,
    mainBranch: config.workspace.mainBranch,
    ide: config.workspace.ide,
  };
}

type ParamsRequest = Request & { params: Record<string, string> };

type WsInboundMessage =
  | { type: "input"; data: string }
  | { type: "sendKeys"; hexBytes: string[] }
  | { type: "selectPane"; pane: number }
  | { type: "resize"; cols: number; rows: number; initialPane?: number };

type WsOutboundMessage =
  | { type: "attached" }
  | { type: "output"; data: string }
  | { type: "exit"; exitCode: number }
  | { type: "error"; message: string }
  | { type: "scrollback"; data: string };

function parseWsMessage(raw: string | Buffer): WsInboundMessage | null {
  try {
    const str = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    const msg: unknown = JSON.parse(str);
    if (!isRecord(msg)) return null;
    const m = msg;
    switch (m.type) {
      case "input":
        return typeof m.data === "string" ? { type: "input", data: m.data } : null;
      case "sendKeys":
        return isStringArray(m.hexBytes)
          ? { type: "sendKeys", hexBytes: m.hexBytes }
          : null;
      case "selectPane":
        return typeof m.pane === "number" ? { type: "selectPane", pane: m.pane } : null;
      case "resize":
        return typeof m.cols === "number" && typeof m.rows === "number"
          ? {
            type: "resize",
            cols: m.cols,
            rows: m.rows,
            initialPane: typeof m.initialPane === "number" ? m.initialPane : undefined,
          }
          : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

// --- HTTP helpers ---

/** Send a WsOutboundMessage. Hot-path messages (output/scrollback) use a
 *  single-character prefix to avoid JSON encode/decode overhead. */
function sendWs(ws: { send: (data: string) => void }, msg: WsOutboundMessage): void {
  switch (msg.type) {
    case "output":
      ws.send("o" + msg.data);
      break;
    case "scrollback":
      ws.send("s" + msg.data);
      break;
    default:
      ws.send(JSON.stringify(msg));
  }
}

function sendAgentsWs(ws: { readyState: number; send: (data: string) => void }, msg: AgentsUiConversationEvent): void {
  if (ws.readyState <= 1) {
    ws.send(JSON.stringify(msg));
  }
}

/** Log label for a project route: `METHOD /path` with the given params filled in. */
function routeLabel(method: string, path: string, params: Record<string, string> = {}): string {
  return `${method} ${path.replace(/:(\w+)/g, (placeholder: string, key: string) => params[key] ?? placeholder)}`;
}

/** Wrap an async API handler to catch and log unhandled errors. */
function catching(label: string, fn: () => Promise<Response>): Promise<Response> {
  return fn().catch((err: unknown) => {
    if (err instanceof LifecycleError) {
      log.warn(`[api:${err.status}] ${label}: ${err.message}`);
      return errorResponse(err.message, err.status);
    }

    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[api:error] ${label}: ${msg}`);
    return errorResponse(msg);
  });
}

const routeWorktreeResolverDeps = {
  runtime: projectRuntime,
  reconcile: () => reconciliationService.reconcile(PROJECT_DIR, { force: true }),
  guards: busyGuards,
};

/** A route's worktree, checked against the runtime. */
async function resolveRouteWorktree(worktreeId: string): Promise<ManagedWorktreeRuntimeState> {
  return await resolveRouteWorktreeWith(worktreeId, routeWorktreeResolverDeps, { requireIdle: false });
}

/** Like `resolveRouteWorktree`, and also 409 while the worktree is being created, removed, or has its tabs updated. */
async function resolveIdleRouteWorktree(worktreeId: string): Promise<ManagedWorktreeRuntimeState> {
  return await resolveRouteWorktreeWith(worktreeId, routeWorktreeResolverDeps, { requireIdle: true });
}

/** A create request names its target branch: 409 while another creation targets it, or while the
 *  worktree currently on it is busy. */
function ensureCreateTargetNotBusy(branch: string): void {
  if (worktreeCreationTracker.hasBranch(branch)) {
    throw new LifecycleError(`Worktree is being created: ${branch}`, 409);
  }
  const existing = projectRuntime.getWorktreeByBranch(branch);
  if (existing) busyGuards.ensureNotBusy(existing.worktreeId, branch);
}

async function resolveTerminalWorktree(worktreeId: string): Promise<{
  worktreeId: string;
  attachTarget: TerminalAttachTarget;
  agentName: WorktreeSnapshot["agentName"];
}> {
  let state = await resolveIdleRouteWorktree(worktreeId);
  if (!state.session.exists || !state.session.sessionName) {
    await reconciliationService.reconcile(PROJECT_DIR);
    state = await resolveIdleRouteWorktree(worktreeId);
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

async function resolveAgentsTerminalWorktree(worktreeId: string): Promise<{
  ok: true;
  data: {
    worktreeId: string;
    attachTarget: TerminalAttachTarget;
  };
} | {
  ok: false;
  response: Response;
}> {
  try {
    return {
      ok: true,
      data: await resolveTerminalWorktree(worktreeId),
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
  const { worktreeId, branch } = await resolveIdleRouteWorktree(id);
  await reconciliationService.reconcile(PROJECT_DIR);
  const launch = buildNativeTerminalLaunch({
    branch,
    state: projectRuntime.getWorktree(worktreeId),
    tmuxCommand: buildNativeTerminalTmuxCommand(Bun.env),
    sessionPrefix: `wm-native-${PORT}-`,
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

async function hasValidControlToken(req: Request): Promise<boolean> {
  const authHeader = req.headers.get("Authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  return token === await loadControlToken();
}

// --- Process helpers ---

async function getWorktreeGitDirs(): Promise<Map<string, string>> {
  const gitDirs = new Map<string, string>();
  const projectRoot = resolve(PROJECT_DIR);
  for (const entry of await git.listLiveWorktrees(projectRoot)) {
    if (entry.bare || resolve(entry.path) === projectRoot || !entry.branch) continue;
    gitDirs.set(entry.branch, await git.resolveWorktreeGitDir(entry.path));
  }
  return gitDirs;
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

async function readProjectSnapshot(reconcileOptions: ReconcileOptions = {}): Promise<ProjectSnapshot> {
  const linearApiKey = Bun.env.LINEAR_API_KEY;
  const linearIssuesPromise = config.integrations.linear.enabled && linearApiKey?.trim()
    ? fetchAssignedIssues()
    : Promise.resolve({ ok: true as const, data: [] });
  await reconciliationService.reconcile(PROJECT_DIR, reconcileOptions);
  const archiveState = await archiveStateService.prune(projectRuntime.listWorktrees().map((worktree) => worktree.path));
  const linearResult = await linearIssuesPromise;
  const archivedPaths = buildArchivedWorktreePathSet(archiveState);
  const linearIssues = linearResult.ok ? linearResult.data : [];
  return buildProjectSnapshot({
    projectName: config.name,
    mainBranch: config.workspace.mainBranch,
    runtime: projectRuntime,
    creatingWorktrees: worktreeCreationTracker.list(),
    pendingCreations: worktreeCreationTracker.listPending(),
    notifications: runtimeNotifications.list(),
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

// --- API handler functions (thin I/O layer, testable by injecting deps) ---

async function apiGetProject(): Promise<Response> {
  return jsonResponse(await readProjectSnapshot());
}

async function apiGetWorktrees(): Promise<Response> {
  return jsonResponse({ worktrees: (await readWorktrees()).worktrees });
}

function findSnapshotWorktree(snapshot: ProjectSnapshot, worktreeId: string): WorktreeSnapshot | null {
  return snapshot.worktrees.find((worktree) => worktree.id === worktreeId) ?? null;
}

async function resolveAgentsWorktree(worktreeId: string): Promise<{
  ok: true;
  worktree: WorktreeSnapshot;
} | {
  ok: false;
  response: Response;
}> {
  const snapshot = await readProjectSnapshot();
  const worktree = findSnapshotWorktree(snapshot, worktreeId);
  if (!worktree) {
    log.warn(`[api:404] agents worktree not found: ${worktreeId}`);
    return {
      ok: false,
      response: errorResponse(`Worktree not found: ${worktreeId}`, 404),
    };
  }

  return {
    ok: true,
    worktree,
  };
}

function resolveWorktreeAgentChatSupport(worktree: WorktreeSnapshot, action: "chat" | "interrupt") {
  return resolveAgentChatSupport({
    agentId: worktree.agentName,
    agentLabel: worktree.agentLabel,
    agent: worktree.agentName ? getAgentDefinition(customAgents.list(), worktree.agentName) : null,
    action,
  });
}

function resolveWorktreeTerminalSubmitDelayMs(agentName: WorktreeSnapshot["agentName"]): number {
  return resolveAgentTerminalSubmitDelayMs({
    agentId: agentName,
    agent: agentName ? getAgentDefinition(customAgents.list(), agentName) : null,
  });
}

function withClaudeLiveConversation(
  response: AgentsUiWorktreeConversationResponse,
): AgentsUiWorktreeConversationResponse {
  if (response.conversation.provider !== "claudeCode") return response;

  const activeTurnId = claudeConversationStreamService.activeTurnId(response.conversation.conversationId);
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

async function resolveClaudeStreamingLaunchContext(
  worktree: WorktreeSnapshot,
): Promise<{
  ok: true;
  data: ClaudeStreamingLaunchContext | null;
} | {
  ok: false;
  response: Response;
}> {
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
    return errorResponse("Claude is already running in the terminal. Wait for it to finish before sending a web chat message.", 409);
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
    ...(!hasExistingSession && launchContext.data.systemPrompt ? { systemPrompt: launchContext.data.systemPrompt } : {}),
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
  const { worktreeId } = await resolveRouteWorktree(id);
  const resolved = await resolveAgentsWorktree(worktreeId);
  if (!resolved.ok) return resolved.response;

  const chatSupport = resolveWorktreeAgentChatSupport(resolved.worktree, "chat");
  if (!chatSupport.ok) {
    return errorResponse(chatSupport.error, chatSupport.status);
  }

  const result = chatSupport.data.provider === "claude"
    ? await claudeConversationService.attachWorktreeConversation(resolved.worktree)
    : await worktreeConversationService.attachWorktreeConversation(resolved.worktree);
  return result.ok
    ? jsonResponse(withClaudeLiveConversation(result.data))
    : errorResponse(result.error, result.status);
}

async function apiGetAgentsWorktreeHistory(id: string): Promise<Response> {
  const { worktreeId } = await resolveRouteWorktree(id);
  const resolved = await resolveAgentsWorktree(worktreeId);
  if (!resolved.ok) return resolved.response;

  const chatSupport = resolveWorktreeAgentChatSupport(resolved.worktree, "chat");
  if (!chatSupport.ok) {
    return errorResponse(chatSupport.error, chatSupport.status);
  }

  const result = chatSupport.data.provider === "claude"
    ? await claudeConversationService.readWorktreeConversation(resolved.worktree)
    : await worktreeConversationService.readWorktreeConversation(resolved.worktree);
  return result.ok
    ? jsonResponse(withClaudeLiveConversation(result.data))
    : errorResponse(result.error, result.status);
}

async function apiSendAgentsWorktreeMessage(id: string, req: Request): Promise<Response> {
  const { worktreeId } = await resolveRouteWorktree(id);
  await disarmOneshotIfArmed(worktreeId, "agents-send-message");
  const parsed = await parseJsonBody(req, AgentsSendMessageRequestSchema);
  if (!parsed.ok) return parsed.response;

  const resolved = await resolveAgentsWorktree(worktreeId);
  if (!resolved.ok) return resolved.response;
  if (!resolved.worktree.mux) {
    return errorResponse("Open this worktree in the main dashboard before sending messages here", 409);
  }

  const chatSupport = resolveWorktreeAgentChatSupport(resolved.worktree, "chat");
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
  const { worktreeId } = await resolveRouteWorktree(id);
  await disarmOneshotIfArmed(worktreeId, "agents-interrupt");
  const resolved = await resolveAgentsWorktree(worktreeId);
  if (!resolved.ok) return resolved.response;
  if (!resolved.worktree.mux) {
    return errorResponse("Open this worktree in the main dashboard before interrupting it here", 409);
  }

  const chatSupport = resolveWorktreeAgentChatSupport(resolved.worktree, "interrupt");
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
  const activeClaudeInterrupt = claudeConversationStreamService.interrupt(conversationResult.data.conversation.conversationId);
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
  const { worktreeId, branch } = await resolveRouteWorktree(id);
  return busyGuards.withMutatingTab(worktreeId, branch, async () => {
    await lifecycleService.refreshAgentTerminal(worktreeId);
    return jsonResponse({ ok: true });
  });
}

async function loadAgentsConversationInitialState(
  id: string,
): Promise<{
  ok: true;
  data: AgentsUiWorktreeConversationResponse;
} | {
  ok: false;
  message: string;
}> {
  let worktreeId: string;
  try {
    ({ worktreeId } = await resolveRouteWorktree(id));
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  const resolved = await resolveAgentsWorktree(worktreeId);
  if (!resolved.ok) {
    return {
      ok: false,
      message: await readErrorMessage(resolved.response),
    };
  }

  const chatSupport = resolveWorktreeAgentChatSupport(resolved.worktree, "chat");
  if (!chatSupport.ok) {
    return {
      ok: false,
      message: chatSupport.error,
    };
  }

  const result = chatSupport.data.provider === "claude"
    ? await claudeConversationService.readWorktreeConversation(resolved.worktree)
    : await worktreeConversationService.readWorktreeConversation(resolved.worktree);
  return result.ok
    ? { ok: true, data: withClaudeLiveConversation(result.data) }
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
  if (!await hasValidControlToken(req)) {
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
      void syncPrStatus(getWorktreeGitDirs, linkedRepos, PROJECT_DIR, prSyncState).catch((err: unknown) => {
        log.error(`[pr] sync after pr_opened failed: ${err}`);
      });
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
  const createLinearTicket = body.createLinearTicket === true;
  const linearTitle = body.linearTitle?.trim() ? body.linearTitle.trim() : undefined;
  // CreateWorktreeRequestSchema already trims, uppercases, and validates the
  // team key shape — body.linearTeamKey is either a valid key or undefined.
  const linearTeamKey = body.linearTeamKey;
  const mode = body.mode;
  const selectedAgents = agents
    ? agents
    : agent
      ? [agent]
      : [config.workspace.defaultAgent];

  if (baseBranch && !isValidBranchName(baseBranch)) {
    return errorResponse("Invalid base branch name", 400);
  }

  if (body.worktreeId && (projectRuntime.getWorktree(body.worktreeId) || worktreeCreationTracker.has(body.worktreeId))) {
    return errorResponse(`Worktree already exists: ${body.worktreeId}`, 409);
  }

  if (createLinearTicket && mode === "existing") {
    return errorResponse("Linear ticket creation is only supported for new branches", 400);
  }

  if (baseBranch && mode === "existing") {
    return errorResponse("Base branch is only supported for new branches", 400);
  }

  if (createLinearTicket && !config.integrations.linear.enabled) {
    return errorResponse("Linear integration is disabled", 400);
  }

  if (createLinearTicket && !config.integrations.linear.createTicketOption) {
    return errorResponse("Linear ticket creation is not enabled for this project", 400);
  }

  if (createLinearTicket && !prompt) {
    return errorResponse("Prompt is required when creating a Linear ticket", 400);
  }

  let resolvedBranch = branch;
  let resolvedPrompt = prompt;
  let resolvedMode = mode;

  if (body.fromLinear) {
    if (createLinearTicket) {
      return errorResponse("fromLinear cannot be combined with createLinearTicket", 400);
    }
    let conversationContext = body.fromLinear.conversationContext?.trim() ?? "";
    let seedBranch: string | null = null;
    if (!conversationContext || !resolvedBranch) {
      // Fall back to fetching the seed server-side when the client didn't pre-resolve it.
      // The CLI's `webmux oneshot --linear` path resolves the seed in-process before
      // calling this endpoint and passes `conversationContext` + `branch` directly,
      // so this fetch only fires for dashboard/REST callers (no double round-trip).
      const seedResult = await buildSeedFromLinear(
        { issueId: body.fromLinear.issueId },
        defaultSeedFromLinearDeps,
      );
      if (!seedResult.ok) {
        return errorResponse(`Linear seed lookup failed: ${seedResult.error}`, seedResult.status);
      }
      if (!conversationContext && seedResult.data.conversationMarkdown) {
        conversationContext = seedResult.data.conversationMarkdown;
      }
      seedBranch = seedResult.data.branch;
      if (!resolvedBranch && seedBranch) {
        resolvedBranch = seedBranch;
        // Use "existing" mode when the seed pointed to a real branch (avoids fresh-create).
        if (seedResult.data.source !== "none") resolvedMode = "existing";
      }
    }
    if (conversationContext) {
      resolvedPrompt = resolvedPrompt
        ? `${conversationContext}\n\n---\n\n${resolvedPrompt}`
        : conversationContext;
    }
  }

  if (createLinearTicket) {
    const resolvedTitle = await resolveLinearTicketTitle({
      explicitTitle: linearTitle,
      prompt: prompt ?? "",
      autoName: config.autoName,
    });
    if (!resolvedTitle) {
      return errorResponse("Linear ticket title could not be derived from the prompt", 400);
    }

    if (!linearTeamKey) {
      return errorResponse(
        "Linear team is required to create a ticket. Provide `linearTeamKey` (e.g. \"ENG\").",
        400,
      );
    }

    const teamResult = await fetchTeamByKey(linearTeamKey);
    if (!teamResult.ok) {
      return errorResponse(teamResult.error, teamResult.status);
    }

    const linearResult = await createLinearIssue({
      title: resolvedTitle.title,
      description: resolvedPrompt ?? "",
      teamId: teamResult.data.id,
    });
    if (!linearResult.ok) {
      return errorResponse(linearResult.error, 502);
    }

    resolvedBranch = linearResult.data.branchName;
    log.info(
      `[linear] created ticket ${linearResult.data.identifier} branch=${linearResult.data.branchName} title="${linearResult.data.title.slice(0, 80)}" titleSource=${resolvedTitle.source}`,
    );
  }

  if (resolvedBranch) {
    const targetBranches = buildCreateWorktreeTargets(resolvedBranch, selectedAgents.map((agent) => ({ agent }))).map((target) => target.branch);
    for (const targetBranch of targetBranches) {
      ensureCreateTargetNotBusy(targetBranch);
    }

    if (baseBranch && targetBranches.some((targetBranch) => targetBranch === baseBranch)) {
      return errorResponse("Base branch must differ from branch name", 400);
    }
  }

  const oneshot = normalizeOneshotConfig(body.oneshot);
  log.info(
    `[worktree:add] mode=${mode ?? "new"}${resolvedBranch ? ` branch=${resolvedBranch}` : ""}${baseBranch ? ` base=${baseBranch}` : ""}${profile ? ` profile=${profile}` : ""} agents=${selectedAgents.join(",")}${createLinearTicket ? " linearTicket=true" : ""}${prompt ? ` prompt="${prompt.slice(0, 80)}"` : ""}${oneshot ? " oneshot=armed" : ""}`,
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
  log.info(`[worktree:add] done branches=${result.worktrees.map((worktree) => worktree.branch).join(",")} ms=${Date.now() - startedAt}`);
  return jsonResponse({
    worktrees: result.worktrees.map((worktree) => ({ ...worktree, tmux: buildWorktreeTmuxTarget(PROJECT_DIR, worktree.branch) })),
  }, 201);
}

async function apiDeleteWorktree(id: string): Promise<Response> {
  const { worktreeId, branch } = await resolveRouteWorktree(id);
  return busyGuards.withRemoving(worktreeId, branch, async () => {
    log.info(`[worktree:rm] branch=${branch} worktreeId=${worktreeId}`);
    const startedAt = Date.now();
    await lifecycleService.removeWorktree(worktreeId);
    log.info(`[worktree:rm] done branch=${branch} ms=${Date.now() - startedAt}`);
    return jsonResponse({ ok: true });
  });
}

async function apiOpenWorktree(id: string, req: Request): Promise<Response> {
  const { worktreeId, branch } = await resolveRouteWorktree(id);
  const parsed = await parseJsonBody(req, OpenWorktreeRequestSchema);
  if (!parsed.ok) return parsed.response;
  const prompt = parsed.data.prompt?.trim() ? parsed.data.prompt.trim() : undefined;
  const oneshot = normalizeOneshotConfig(parsed.data.oneshot);
  log.info(`[worktree:open] branch=${branch}${prompt ? ` prompt="${prompt.slice(0, 80)}"` : ""}${oneshot ? " oneshot=armed" : ""}`);
  // Intentionally NOT disarming here: opening a closed session is "let me peek
  // at the agent's progress", not "I'm taking over". The actual interaction
  // (terminal input, chat send, upload, etc.) is what fires disarm.
  const tmuxTarget = await openGuardedWorktree(worktreeId, branch, { prompt, ...(oneshot ? { oneshot } : {}) });
  return jsonResponse({ ok: true, tmux: tmuxTarget });
}

/** Open a worktree, 409 while it is busy; returns where its window is. */
async function openGuardedWorktree(
  worktreeId: string,
  branch: string,
  options: { prompt?: string; oneshot?: OneshotMeta } = {},
): Promise<TmuxTarget> {
  return await busyGuards.withMutatingTab(worktreeId, branch, async () => {
    const startedAt = Date.now();
    const result = await lifecycleService.openWorktree(worktreeId, options);
    log.info(`[worktree:open] done branch=${result.branch} worktreeId=${result.worktreeId} ms=${Date.now() - startedAt}`);
    return buildWorktreeTmuxTarget(PROJECT_DIR, result.branch);
  });
}

async function apiPruneWorktrees(req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, PruneWorktreesRequestSchema);
  if (!parsed.ok) return parsed.response;
  const dryRun = parsed.data.dryRun === true;
  log.info(`[worktree:prune]${dryRun ? " dryRun=true" : ""}${parsed.data.branches ? ` confirmed=${parsed.data.branches.join(",")}` : ""}`);
  const startedAt = Date.now();
  const result = await lifecycleService.pruneWorktrees({
    dryRun,
    ...(parsed.data.branches ? { branches: parsed.data.branches } : {}),
    skip: (worktreeId) => busyGuards.isBusy(worktreeId),
    guardRemoval: (worktreeId, branch, remove) => busyGuards.withRemoving(worktreeId, branch, remove),
  });
  log.info(`[worktree:prune] done branches=${result.removedBranches.join(",")} skipped=${result.skipped.length} failed=${result.failed.length} ms=${Date.now() - startedAt}`);
  return jsonResponse({ branches: result.removedBranches, skipped: result.skipped, failed: result.failed });
}

async function apiRestoreSessions(): Promise<Response> {
  await reconciliationService.reconcile(PROJECT_DIR, { force: true });
  const result = await restoreOpenSessions({
    readSavedBranches: async () => (await readOpenSessionsSnapshot(await git.resolveWorktreeGitDir(PROJECT_DIR))).branches,
    findWorktree: (branch) => {
      const state = projectRuntime.getWorktreeByBranch(branch);
      return state ? { worktreeId: state.worktreeId, open: state.session.exists } : null;
    },
    openWorktree: openGuardedWorktree,
  });
  log.info(`[sessions:restore] restored=${result.restored.length} skipped=${result.skipped.length} failed=${result.failed.length}`);
  return jsonResponse(result);
}

async function apiCloseWorktree(id: string): Promise<Response> {
  const { worktreeId, branch } = await resolveIdleRouteWorktree(id);
  log.info(`[worktree:close] branch=${branch}`);
  const startedAt = Date.now();
  await disarmOneshotIfArmed(worktreeId, "close-worktree");
  await lifecycleService.closeWorktree(worktreeId);
  log.info(`[worktree:close] done branch=${branch} ms=${Date.now() - startedAt}`);
  return jsonResponse({ ok: true });
}

async function apiSetWorktreeArchived(id: string, req: Request): Promise<Response> {
  const { worktreeId, branch } = await resolveIdleRouteWorktree(id);
  const parsed = await parseJsonBody(req, SetWorktreeArchivedRequestSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  log.info(`[worktree:archive] branch=${branch} archived=${body.archived}`);
  const startedAt = Date.now();
  await disarmOneshotIfArmed(worktreeId, "archive-worktree");
  await lifecycleService.setWorktreeArchived(worktreeId, body.archived);
  log.info(`[worktree:archive] done branch=${branch} archived=${body.archived} ms=${Date.now() - startedAt}`);
  return jsonResponse({ ok: true, archived: body.archived });
}

async function apiCreateWorktreeTab(id: string): Promise<Response> {
  const { worktreeId, branch } = await resolveRouteWorktree(id);
  return busyGuards.withMutatingTab(worktreeId, branch, async () => {
    log.info(`[worktree:tab:create] branch=${branch}`);
    const result = await lifecycleService.createWorktreeTab(worktreeId);
    return jsonResponse({ tab: result.tab }, 201);
  });
}

async function apiSelectWorktreeTab(id: string, tabId: string): Promise<Response> {
  const { worktreeId, branch } = await resolveRouteWorktree(id);
  return busyGuards.withMutatingTab(worktreeId, branch, async () => {
    log.info(`[worktree:tab:select] branch=${branch} tab=${tabId}`);
    await lifecycleService.selectWorktreeTab(worktreeId, tabId);
    return jsonResponse({ ok: true });
  });
}

async function apiDeleteWorktreeTab(id: string, tabId: string): Promise<Response> {
  const { worktreeId, branch } = await resolveRouteWorktree(id);
  return busyGuards.withMutatingTab(worktreeId, branch, async () => {
    log.info(`[worktree:tab:delete] branch=${branch} tab=${tabId}`);
    await lifecycleService.deleteWorktreeTab(worktreeId, tabId);
    return jsonResponse({ ok: true });
  });
}

async function apiSetWorktreeLabel(id: string, req: Request): Promise<Response> {
  const { worktreeId, branch } = await resolveIdleRouteWorktree(id);
  const parsed = await parseJsonBody(req, SetWorktreeLabelRequestSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  log.info(`[worktree:label] branch=${branch} label=${body.label ? JSON.stringify(body.label) : "null"}`);
  const startedAt = Date.now();
  const result = await lifecycleService.setWorktreeLabel(worktreeId, body.label);
  log.info(`[worktree:label] done branch=${branch} label=${result.label ? JSON.stringify(result.label) : "null"} ms=${Date.now() - startedAt}`);
  return jsonResponse({ ok: true, label: result.label });
}

async function apiSetWorktreeProfile(id: string, req: Request): Promise<Response> {
  const { worktreeId, branch } = await resolveIdleRouteWorktree(id);
  const parsed = await parseJsonBody(req, SetWorktreeProfileRequestSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  log.info(`[worktree:profile] branch=${branch} profile=${body.profile}`);
  const startedAt = Date.now();
  const result = await lifecycleService.setWorktreeProfile(worktreeId, body.profile);
  log.info(`[worktree:profile] done branch=${branch} profile=${result.profile} restarted=${result.restarted} ms=${Date.now() - startedAt}`);
  return jsonResponse({ ok: true, profile: result.profile, restarted: result.restarted });
}

async function apiSendPrompt(id: string, req: Request): Promise<Response> {
  const { worktreeId, branch } = await resolveRouteWorktree(id);
  const parsed = await parseJsonBody(req, SendWorktreePromptRequestSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  const text = body.text;
  const preamble = body.preamble;
  log.info(`[worktree:send] branch=${branch} text="${text.slice(0, 80)}"`);
  await disarmOneshotIfArmed(worktreeId, "send-prompt");
  const terminalWorktree = await resolveTerminalWorktree(worktreeId);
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

async function apiMergeWorktree(id: string): Promise<Response> {
  const { worktreeId, branch } = await resolveIdleRouteWorktree(id);
  log.info(`[worktree:merge] branch=${branch}`);
  const startedAt = Date.now();
  await disarmOneshotIfArmed(worktreeId, "merge-worktree");
  await lifecycleService.mergeWorktree(worktreeId);
  log.info(`[worktree:merge] done branch=${branch} ms=${Date.now() - startedAt}`);
  return jsonResponse({ ok: true });
}

async function apiSetLinearAutoCreate(req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, ToggleEnabledRequestSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  linearAutoCreateEnabled = body.enabled;
  if (linearAutoCreateEnabled) {
    resetLinearAutoCreateState(linearAutoCreateState);
    startLinearAutoCreate();
    log.info("[config] Linear auto-create worktrees enabled");
  } else {
    stopLinearAutoCreateMonitor();
    log.info("[config] Linear auto-create worktrees disabled");
  }

  await persistLocalLinearConfig(PROJECT_DIR, { autoCreateWorktrees: linearAutoCreateEnabled });

  return jsonResponse({ ok: true, enabled: linearAutoCreateEnabled });
}

async function apiSetAutoRemoveOnMerge(req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, ToggleEnabledRequestSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  autoRemoveOnMergeEnabled = body.enabled;
  log.info(`[config] Auto-remove on merge ${autoRemoveOnMergeEnabled ? "enabled" : "disabled"}`);

  await persistLocalGitHubConfig(PROJECT_DIR, { autoRemoveOnMerge: autoRemoveOnMergeEnabled });

  return jsonResponse({ ok: true, enabled: autoRemoveOnMergeEnabled });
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

type WorktreePostToLinearOutcome =
  | { ok: true; data: { issueId: string; issueUrl: string; commentUrl: string | null; attachmentUrl: string } }
  | { ok: false; error: string; status: number };

/** Why the Linear API can't be called: the integration is disabled (400) or LINEAR_API_KEY is missing (503). */
function linearUnavailable(): { error: string; status: number } | null {
  if (!config.integrations.linear.enabled) return { error: "Linear integration is disabled", status: 400 };
  if (!Bun.env.LINEAR_API_KEY?.trim()) return { error: "LINEAR_API_KEY not set", status: 503 };
  return null;
}

/** Shared between the HTTP handler and the server-side oneshot watcher. Resolves
 *  the worktree's conversation and exports it via `exportConversationToLinear`. */
async function postWorktreeConversationToLinear(
  worktreeId: string,
  target: PostWorktreeToLinearTarget,
): Promise<WorktreePostToLinearOutcome> {
  const unavailable = linearUnavailable();
  if (unavailable) return { ok: false, ...unavailable };

  const resolved = await resolveAgentsWorktree(worktreeId);
  if (!resolved.ok) {
    return { ok: false, error: `Worktree not found: ${worktreeId}`, status: 404 };
  }

  const chatSupport = resolveWorktreeAgentChatSupport(resolved.worktree, "chat");
  if (!chatSupport.ok) return { ok: false, error: chatSupport.error, status: chatSupport.status };

  const conversationResult = chatSupport.data.provider === "claude"
    ? await claudeConversationService.readWorktreeConversation(resolved.worktree)
    : await worktreeConversationService.readWorktreeConversation(resolved.worktree);
  if (!conversationResult.ok) return { ok: false, error: conversationResult.error, status: conversationResult.status };

  const prUrl = resolved.worktree.prs.find((pr) => pr.state === "open" || pr.state === "merged")?.url ?? null;

  const exportInput: ExportConversationInput = {
    target,
    branch: resolved.worktree.branch,
    baseBranch: resolved.worktree.baseBranch ?? null,
    agent: resolved.worktree.agentName ?? null,
    prUrl,
    conversation: conversationResult.data.conversation,
    webmuxVersion: pkg.version,
  };
  const deps: ExportConversationDependencies = {
    fetchIssueWithAttachments,
    fetchTeamByKey,
    createLinearIssue,
    uploadAttachmentFile,
    attachToIssue,
    createIssueComment,
  };
  const result = await exportConversationToLinear(exportInput, deps);
  if (!result.ok) return { ok: false, error: result.error, status: result.status };
  return { ok: true, data: result.data };
}

async function apiPostWorktreeToLinear(id: string, req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, PostWorktreeToLinearRequestSchema);
  if (!parsed.ok) return parsed.response;
  const { worktreeId } = await resolveRouteWorktree(id);
  const outcome = await postWorktreeConversationToLinear(worktreeId, parsed.data.target);
  if (!outcome.ok) return errorResponse(outcome.error, outcome.status);
  return jsonResponse({
    ok: true,
    issueId: outcome.data.issueId,
    issueUrl: outcome.data.issueUrl,
    commentUrl: outcome.data.commentUrl,
    attachmentUrl: outcome.data.attachmentUrl,
  });
}

async function apiSyncWorktreePrs(id: string): Promise<Response> {
  const { worktreeId } = await resolveRouteWorktree(id);
  await syncPrStatus(getWorktreeGitDirs, config.integrations.github.linkedRepos, PROJECT_DIR, prSyncState);
  const snapshot = await readProjectSnapshot();
  const worktree = findSnapshotWorktree(snapshot, worktreeId);
  if (!worktree) {
    log.warn(`[api:404] syncWorktreePrs snapshot has no worktree: ${worktreeId}`);
    return errorResponse(`Worktree not found: ${worktreeId}`, 404);
  }
  return jsonResponse(worktree);
}

async function apiGetLinearIssues(): Promise<Response> {
  const apiKey = Bun.env.LINEAR_API_KEY;
  const fetchResult = config.integrations.linear.enabled && apiKey?.trim()
    ? await fetchAssignedIssues()
    : undefined;
  const result = buildLinearIssuesResponse({
    integrationEnabled: config.integrations.linear.enabled,
    apiKey,
    fetchResult,
  });
  if (!result.ok) return errorResponse(result.error, 502);
  return jsonResponse(result.data);
}

async function apiCheckLinearDuplicate(req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, LinearDuplicateCheckRequestSchema);
  if (!parsed.ok) return parsed.response;
  const unavailable = linearUnavailable();
  if (unavailable) return errorResponse(unavailable.error, unavailable.status);

  const result = await checkLinearDuplicate({ ...parsed.data, autoName: config.autoName });
  if (!result.ok) return errorResponse(result.error, result.status);
  log.info(`[linear:duplicate-check] team=${parsed.data.teamKey} titleSource=${result.data.titleSource} duplicate=${result.data.duplicate?.identifier ?? "none"}`);
  return jsonResponse(result.data);
}

async function apiCreateLinearIssue(req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, CreateLinearIssueRequestSchema);
  if (!parsed.ok) return parsed.response;
  const unavailable = linearUnavailable();
  if (unavailable) return errorResponse(unavailable.error, unavailable.status);

  const result = await createTeamLinearIssue(parsed.data);
  if (!result.ok) return errorResponse(result.error, result.status);
  log.info(`[linear:create-issue] team=${parsed.data.teamKey} issue=${result.data.identifier}`);
  return jsonResponse(result.data);
}

function apiGetAutoNameConfig(): Response {
  const apiKey = Bun.env.LINEAR_API_KEY;
  const linearAvailability = !config.integrations.linear.enabled
    ? "disabled"
    : !apiKey?.trim()
      ? "missing_api_key"
      : "ready";
  return jsonResponse({ autoName: config.autoName, linearAvailability });
}

const worktreePortApiDeps: WorktreePortApiDeps = {
  projectDir: PROJECT_DIR,
  portRegistrations: portRegistrationService,
};

async function apiListWorktreePorts(id: string): Promise<Response> {
  const { worktreeId } = await resolveRouteWorktree(id);
  return listWorktreePorts(worktreePortApiDeps, worktreeId);
}

async function apiRegisterWorktreePort(id: string, req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, RegisterWorktreePortRequestSchema);
  if (!parsed.ok) return parsed.response;
  const { worktreeId } = await resolveRouteWorktree(id);
  return registerWorktreePort(worktreePortApiDeps, worktreeId, parsed.data);
}

async function apiDeleteWorktreePort(id: string, label: string): Promise<Response> {
  const { worktreeId } = await resolveRouteWorktree(id);
  return deleteWorktreePort(worktreePortApiDeps, worktreeId, label);
}

const worktreeArtifactApiDeps: WorktreeArtifactApiDeps = {
  resolveGitDir: (worktreePath) => git.resolveWorktreeGitDir(worktreePath),
};

async function apiListWorktreeArtifacts(id: string): Promise<Response> {
  return listWorktreeArtifacts(worktreeArtifactApiDeps, await resolveRouteWorktree(id));
}

async function apiRegisterWorktreeArtifact(id: string, req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, RegisterWorktreeArtifactRequestSchema);
  if (!parsed.ok) return parsed.response;
  return registerWorktreeArtifact(worktreeArtifactApiDeps, await resolveIdleRouteWorktree(id), parsed.data);
}

async function apiDeleteWorktreeArtifact(id: string, artifactId: string): Promise<Response> {
  return deleteWorktreeArtifact(worktreeArtifactApiDeps, await resolveIdleRouteWorktree(id), artifactId);
}

async function apiFetchWorktreeArtifactContent(id: string, artifactId: string): Promise<Response> {
  return fetchWorktreeArtifactContent(worktreeArtifactApiDeps, await resolveRouteWorktree(id), artifactId);
}

const MAX_DIFF_BYTES = 200 * 1024;

async function apiGetWorktreeDiff(id: string): Promise<Response> {
  const state = await resolveIdleRouteWorktree(id);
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

const ALLOWED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

function sanitizeFilename(name: string): string {
  // Strip directory components, replace unsafe chars
  const base = name.split("/").pop()?.split("\\").pop() ?? "upload";
  return base.replace(/[^a-zA-Z0-9._-]/g, "_") || "upload";
}

async function apiUploadFiles(id: string, req: Request): Promise<Response> {
  const { worktreeId, branch } = await resolveRouteWorktree(id);
  await disarmOneshotIfArmed(worktreeId, "upload-files");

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

function parseRunIdParam(params: Record<string, string>):
  | { ok: true; data: number }
  | { ok: false; response: Response } {
  const parsed = parseParams(params, RunIdParamsSchema);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    data: parsed.data.runId,
  };
}

function parseNotificationIdParam(params: Record<string, string>):
  | { ok: true; data: number }
  | { ok: false; response: Response } {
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
      return server.upgrade(req, { data: { kind: "agents", prefix: instancePrefix, worktreeId, conversationId: null, unsubscribe: null } })
        ? undefined
        : new Response("WebSocket upgrade failed", { status: 400 });
    },

    [projectApiPaths.streamTerminal]: (req, server) => {
      const parsed = parseParams(req.params, WorktreeIdParamsSchema);
      if (!parsed.ok) return parsed.response;
      const worktreeId = parsed.data.id;
      return server.upgrade(req, {
        data: { kind: "terminal", prefix: instancePrefix, worktreeId, attachId: null, attached: false, pendingSize: null },
      })
        ? undefined
        : new Response("WebSocket upgrade failed", { status: 400 });
    },

    [projectApiPaths.fetchConfig]: {
      GET: () => jsonResponse(getFrontendConfig()),
    },

    [projectApiPaths.fetchAvailableBranches]: {
      GET: (req) => catching(routeLabel("GET", projectApiPaths.fetchAvailableBranches), () => apiListBranches(req)),
    },

    [projectApiPaths.fetchBaseBranches]: {
      GET: () => catching(routeLabel("GET", projectApiPaths.fetchBaseBranches), () => apiListBaseBranches()),
    },

    [projectApiPaths.fetchProject]: {
      GET: () => catching(routeLabel("GET", projectApiPaths.fetchProject), () => apiGetProject()),
    },

    [projectApiPaths.attachAgentsWorktreeConversation]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.attachAgentsWorktreeConversation, { id }), () => apiAttachAgentsWorktree(id));
      },
    },

    [projectApiPaths.fetchAgentsWorktreeConversationHistory]: {
      GET: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("GET", projectApiPaths.fetchAgentsWorktreeConversationHistory, { id }), () => apiGetAgentsWorktreeHistory(id));
      },
    },

    [projectApiPaths.sendAgentsWorktreeConversationMessage]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(
          routeLabel("POST", projectApiPaths.sendAgentsWorktreeConversationMessage, { id }),
          () => apiSendAgentsWorktreeMessage(id, req),
        );
      },
    },

    [projectApiPaths.interruptAgentsWorktreeConversation]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(
          routeLabel("POST", projectApiPaths.interruptAgentsWorktreeConversation, { id }),
          () => apiInterruptAgentsWorktree(id),
        );
      },
    },

    [projectApiPaths.postRuntimeEvent]: {
      POST: (req) => catching(routeLabel("POST", projectApiPaths.postRuntimeEvent), () => apiRuntimeEvent(req)),
    },

    [projectApiPaths.fetchWorktrees]: {
      GET: () => catching(routeLabel("GET", projectApiPaths.fetchWorktrees), () => apiGetWorktrees()),
      POST: (req) => catching(routeLabel("POST", projectApiPaths.createWorktree), () => apiCreateWorktree(req)),
    },

    [projectApiPaths.pruneWorktrees]: {
      POST: (req) => catching(routeLabel("POST", projectApiPaths.pruneWorktrees), () => apiPruneWorktrees(req)),
    },

    [projectApiPaths.restoreSessions]: {
      POST: () => catching(routeLabel("POST", projectApiPaths.restoreSessions), () => apiRestoreSessions()),
    },

    [projectApiPaths.removeWorktree]: {
      DELETE: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("DELETE", projectApiPaths.removeWorktree, { id }), () => apiDeleteWorktree(id));
      },
    },

    [projectApiPaths.openWorktree]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.openWorktree, { id }), () => apiOpenWorktree(id, req));
      },
    },

    [projectApiPaths.fetchNativeTerminalLaunch]: {
      GET: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("GET", projectApiPaths.fetchNativeTerminalLaunch, { id }), () => apiGetNativeTerminalLaunch(id));
      },
    },

    [projectApiPaths.closeWorktree]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.closeWorktree, { id }), () => apiCloseWorktree(id));
      },
    },

    [projectApiPaths.refreshWorktreeAgentTerminal]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.refreshWorktreeAgentTerminal, { id }), () => apiRefreshWorktreeAgentTerminal(id));
      },
    },

    [projectApiPaths.setWorktreeArchived]: {
      PUT: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("PUT", projectApiPaths.setWorktreeArchived, { id }), () => apiSetWorktreeArchived(id, req));
      },
    },

    [projectApiPaths.postWorktreeToLinear]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.postWorktreeToLinear, { id }), () => apiPostWorktreeToLinear(id, req));
      },
    },

    [projectApiPaths.syncWorktreePrs]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.syncWorktreePrs, { id }), () => apiSyncWorktreePrs(id));
      },
    },

    [projectApiPaths.setWorktreeLabel]: {
      PUT: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("PUT", projectApiPaths.setWorktreeLabel, { id }), () => apiSetWorktreeLabel(id, req));
      },
    },

    [projectApiPaths.setWorktreeProfile]: {
      PUT: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("PUT", projectApiPaths.setWorktreeProfile, { id }), () => apiSetWorktreeProfile(id, req));
      },
    },

    [projectApiPaths.sendWorktreePrompt]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.sendWorktreePrompt, { id }), () => apiSendPrompt(id, req));
      },
    },

    [projectApiPaths.uploadWorktreeFiles]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.uploadWorktreeFiles, { id }), () => apiUploadFiles(id, req));
      },
    },

    [projectApiPaths.createWorktreeTab]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.createWorktreeTab, { id }), () => apiCreateWorktreeTab(id));
      },
    },

    [projectApiPaths.selectWorktreeTab]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeTabParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id, tabId } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.selectWorktreeTab, { id, tabId }), () => apiSelectWorktreeTab(id, tabId));
      },
    },

    [projectApiPaths.deleteWorktreeTab]: {
      DELETE: (req) => {
        const parsed = parseParams(req.params, WorktreeTabParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id, tabId } = parsed.data;
        return catching(routeLabel("DELETE", projectApiPaths.deleteWorktreeTab, { id, tabId }), () => apiDeleteWorktreeTab(id, tabId));
      },
    },

    [projectApiPaths.worktreePorts]: {
      GET: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("GET", projectApiPaths.worktreePorts, { id }), () => apiListWorktreePorts(id));
      },
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.worktreePorts, { id }), () => apiRegisterWorktreePort(id, req));
      },
    },

    [projectApiPaths.deleteWorktreePort]: {
      DELETE: (req) => {
        const parsed = parseParams(req.params, WorktreePortParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id, label } = parsed.data;
        return catching(routeLabel("DELETE", projectApiPaths.deleteWorktreePort, { id, label }), () => apiDeleteWorktreePort(id, label));
      },
    },

    [projectApiPaths.worktreeArtifacts]: {
      GET: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("GET", projectApiPaths.worktreeArtifacts, { id }), () => apiListWorktreeArtifacts(id));
      },
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.worktreeArtifacts, { id }), () => apiRegisterWorktreeArtifact(id, req));
      },
    },

    [projectApiPaths.deleteWorktreeArtifact]: {
      DELETE: (req) => {
        const parsed = parseParams(req.params, WorktreeArtifactParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id, artifactId } = parsed.data;
        return catching(routeLabel("DELETE", projectApiPaths.deleteWorktreeArtifact, { id, artifactId }), () => apiDeleteWorktreeArtifact(id, artifactId));
      },
    },

    [projectApiPaths.fetchWorktreeArtifactContent]: {
      GET: (req) => {
        const parsed = parseParams(req.params, WorktreeArtifactParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id, artifactId } = parsed.data;
        return catching(routeLabel("GET", projectApiPaths.fetchWorktreeArtifactContent, { id, artifactId }), () => apiFetchWorktreeArtifactContent(id, artifactId));
      },
    },

    [projectApiPaths.mergeWorktree]: {
      POST: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("POST", projectApiPaths.mergeWorktree, { id }), () => apiMergeWorktree(id));
      },
    },

    [projectApiPaths.fetchWorktreeDiff]: {
      GET: (req) => {
        const parsed = parseParams(req.params, WorktreeIdParamsSchema);
        if (!parsed.ok) return parsed.response;
        const { id } = parsed.data;
        return catching(routeLabel("GET", projectApiPaths.fetchWorktreeDiff, { id }), () => apiGetWorktreeDiff(id));
      },
    },

    [projectApiPaths.fetchLinearIssues]: {
      GET: () => catching(routeLabel("GET", projectApiPaths.fetchLinearIssues), () => apiGetLinearIssues()),
      POST: (req) => catching(routeLabel("POST", projectApiPaths.createLinearIssue), () => apiCreateLinearIssue(req)),
    },

    [projectApiPaths.checkLinearDuplicate]: {
      POST: (req) => catching(routeLabel("POST", projectApiPaths.checkLinearDuplicate), () => apiCheckLinearDuplicate(req)),
    },

    [projectApiPaths.fetchAutoNameConfig]: {
      GET: () => catching(routeLabel("GET", projectApiPaths.fetchAutoNameConfig), async () => apiGetAutoNameConfig()),
    },

    [projectApiPaths.setLinearAutoCreate]: {
      PUT: (req) => catching(routeLabel("PUT", projectApiPaths.setLinearAutoCreate), () => apiSetLinearAutoCreate(req)),
    },

    [projectApiPaths.setAutoRemoveOnMerge]: {
      PUT: (req) => catching(routeLabel("PUT", projectApiPaths.setAutoRemoveOnMerge), () => apiSetAutoRemoveOnMerge(req)),
    },

    [projectApiPaths.pullMain]: {
      POST: (req) => catching(routeLabel("POST", projectApiPaths.pullMain), () => apiPullMain(req)),
    },

    [projectApiPaths.fetchCiLogs]: {
      GET: (req) => {
        const parsed = parseRunIdParam(req.params);
        if (!parsed.ok) return parsed.response;
        return catching(routeLabel("GET", projectApiPaths.fetchCiLogs, { runId: String(parsed.data) }), () => apiCiLogs(parsed.data));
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
            void disarmOneshotIfArmed(worktreeId, "terminal-ws-input");
          }
          write(attachId, msg.data);
          break;
        }
        case "sendKeys": {
          const attachId = getAttachedSessionId(data, ws);
          if (!attachId) return;
          if (projectRuntime.getWorktree(worktreeId)?.oneshot) {
            void disarmOneshotIfArmed(worktreeId, "terminal-ws-send-keys");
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
              const terminalWorktree = await resolveTerminalWorktree(worktreeId);
              const attachId = `${terminalWorktree.worktreeId}:${randomUUID()}`;
              data.attachId = attachId;
              await attach(
                attachId,
                terminalWorktree.attachTarget,
                msg.cols,
                msg.rows,
                msg.initialPane,
              );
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

  // Light-tier loops run for every known project (PR/CI poll, Linear
  // auto-create, oneshot watcher, auto-pull). Heavy work is on-demand:
  // reconciliation runs when a project is read (idle projects in the hub's
  // cross-project listing only on a 30 s staleness window, see
  // `hubReconcileOptions`) and terminals attach only when a client opens one.
  function startLight(): void {
    // Display sync (PR/CI status shown in the dashboard) is gated on dashboard
    // activity -- fast for the project being viewed, slow for the others,
    // off with no dashboard. It ticks at the fast interval; the gate skips.
    stopPrMonitor = startPrMonitor(
      getWorktreeGitDirs,
      config.integrations.github.linkedRepos,
      PROJECT_DIR,
      prSyncState,
      FOCUSED_PR_SYNC_INTERVAL_MS,
      dashboardActivity.prSyncGate(instancePrefix),
    );
    // Auto-remove is headless maintenance: it must run even when the dashboard is
    // closed, so it gets its own ungated sweep instead of riding the display sync.
    stopAutoRemoveMonitor = startAutoRemoveMonitor(async () => {
      if (autoRemoveOnMergeEnabled) {
        await runAutoRemove(autoRemoveDeps);
      }
    });
    if (linearAutoCreateEnabled) {
      startLinearAutoCreate();
    }
    stopOneshotWatcher = startOneshotWatcher({
      projectRuntime,
      lifecycleService,
      postToLinear: async (worktreeId, target) => {
        const outcome = await postWorktreeConversationToLinear(worktreeId, target);
        if (!outcome.ok) throw new Error(outcome.error);
      },
    });
    if (config.workspace.autoPull.enabled) {
      stopAutoPullMonitor = startAutoPullMonitor(
        { git, projectRoot: PROJECT_DIR, mainBranch: config.workspace.mainBranch },
        config.workspace.autoPull.intervalSeconds * 1000,
      );
    }
    stopSessionSnapshot = startSessionSnapshotMonitor({ git, tmux, projectRoot: PROJECT_DIR });
  }

  function stopLight(): void {
    stopPrMonitor?.();
    stopPrMonitor = null;
    stopAutoRemoveMonitor?.();
    stopAutoRemoveMonitor = null;
    stopLinearAutoCreateMonitor();
    // stopLight runs when the project is removed: free its claims for others.
    releaseLinearIssueClaims(linearClaimedIssues, PROJECT_DIR);
    stopOneshotWatcher?.();
    stopOneshotWatcher = null;
    stopAutoPullMonitor?.();
    stopAutoPullMonitor = null;
    stopSessionSnapshot?.();
    stopSessionSnapshot = null;
  }

  async function readWorktrees(
    reconcileOptions: ReconcileOptions = {},
  ): Promise<Pick<ProjectSnapshot, "worktrees" | "pendingCreations">> {
    const snapshot = await readProjectSnapshot(reconcileOptions);
    return { worktrees: snapshot.worktrees, pendingCreations: snapshot.pendingCreations };
  }

  return { prefix: instancePrefix, routes, wsHandlers, readWorktrees, startLight, stopLight };
}

function actualPort(server: Server<WsData>, requested: number): number {
  return server.port ?? requested;
}

// ── Global multi-project server ─────────────────────────────────────────────
// One process, one port. Every known project gets its own runtime + app; the
// shared HTTP server mounts each project's routes under `/api/projects/${prefix}` and the
// shared WebSocket handler dispatches by `ws.data.prefix`. Every project is
// served in this one process; an unknown prefix just falls through to the SPA.

const apps = new Map<string, ProjectApp>();
// Fed by dashboard polls of the hub listing; sets each project's PR sync cadence.
const dashboardActivity = new DashboardActivityTracker();
// Open WebSockets per project, so we can run their cleanup when a project is
// removed and track whether a project is currently being viewed (`active`).
const openSockets = new Map<string, Set<ServerWebSocket<WsData>>>();
const instanceRegistry = createInstanceRegistry();
// Tracks on-add project setups (scaffold config → analyze with Claude → ready)
// so the UI + CLI can show progress. Hub-level: one per machine, keyed by repo.
const projectInitTracker = new ProjectInitTracker();
// Merged notification stream of every served project (`GET /api/notifications/stream`).
const notificationHub = new NotificationHub();
let manager: ProjectManager;
let server: Server<WsData>;
let BOUND_PORT = 0;

async function catchingRoute(label: string, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err: unknown) {
    log.error(`[api] ${label} failed: ${err instanceof Error ? err.message : String(err)}`);
    return errorResponse("Internal error", 500);
  }
}

function parseAgentIdParam(params: Record<string, string>):
  | { ok: true; data: string }
  | { ok: false; response: Response } {
  const parsed = parseParams(params, AgentIdParamsSchema);
  if (!parsed.ok) return parsed;
  const agentId = parsed.data.id.trim();
  if (!agentId) {
    return {
      ok: false,
      response: errorResponse("Invalid agent id", 400),
    };
  }
  return {
    ok: true,
    data: agentId,
  };
}

function customAgentsResponse<T>(result: CustomAgentsResult<T>, toBody: (data: T) => unknown): Response {
  return result.ok ? jsonResponse(toBody(result.data)) : errorResponse(result.error, result.status);
}

async function apiValidateAgent(req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, UpsertCustomAgentRequestSchema);
  if (!parsed.ok) return parsed.response;
  return jsonResponse(validateCustomAgentInput(parsed.data));
}

async function apiCreateAgent(req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, UpsertCustomAgentRequestSchema);
  if (!parsed.ok) return parsed.response;
  return customAgentsResponse(await customAgentsStore.create(parsed.data), (agent) => ({ agent }));
}

async function apiUpdateAgent(agentId: string, req: Request): Promise<Response> {
  const parsed = await parseJsonBody(req, UpsertCustomAgentRequestSchema);
  if (!parsed.ok) return parsed.response;
  return customAgentsResponse(await customAgentsStore.update(agentId, parsed.data), (agent) => ({ agent }));
}

async function apiDeleteAgent(agentId: string): Promise<Response> {
  return customAgentsResponse(await customAgentsStore.remove(agentId), () => ({ ok: true }));
}

function toProjectSummary(p: ManagedProject): { prefix: string; name: string; path: string; active: boolean } {
  return { prefix: p.prefix, name: p.entry.name, path: p.entry.path, active: p.active };
}

function apiListProjects(): Response {
  return jsonResponse({ projects: manager.list().map(toProjectSummary) });
}

/** Worktrees of every served project, for the cross-project sidebar. Idle
 *  projects reconcile on a long staleness window so polling stays cheap. */
async function apiListAllProjectWorktrees(req: Request): Promise<Response> {
  const parsed = parseQuery(req, AllProjectWorktreesQuerySchema);
  if (!parsed.ok) return parsed.response;
  const sources = manager.list().flatMap((p) => {
    const app = apps.get(p.prefix);
    if (!app) return [];
    const reconcileOptions = hubReconcileOptions(p.active);
    return [{
      prefix: p.prefix,
      name: p.entry.name,
      readWorktrees: () => app.readWorktrees(reconcileOptions),
      isServed: () => apps.get(p.prefix) === app,
    }];
  });
  const projects = await listAllProjectWorktrees(parsed.data.focus, sources, dashboardActivity);
  for (const project of projects) {
    if (project.error !== null) {
      log.warn(`[projects-worktrees] ${project.prefix}: ${project.error}`);
    }
  }
  return jsonResponse({ projects });
}

/** A repo is a webmux project once it has a config file. */
function hasProjectConfig(root: string): boolean {
  return existsSync(join(root, ".webmux.yaml")) || existsSync(join(root, ".webmux.local.yaml"));
}

/** Agent used to author config on setup. Prefer Claude; use Codex only when
 *  it's the one actually installed. With neither present, default the
 *  scaffolded config to Claude (analysis is skipped, but the file persists). */
function authoringAgent(): InitAgent {
  return which("codex") && !which("claude") ? "codex" : "claude";
}

const ANALYZE_TIMEOUT_MS = 120_000;

/** I/O for the on-add setup flow. The server is local, so it spawns the agent
 *  with the repo as cwd to scaffold + flesh out `.webmux.yaml`, then registers. */
const projectInitDeps: ProjectInitDeps = {
  analyzerAvailable: () => which("claude") || which("codex"),
  scaffold: async (root) => {
    const context = detectInitProjectContext(root, authoringAgent());
    await Bun.write(join(root, ".webmux.yaml"), buildStarterTemplate(context));
  },
  analyze: async (root) => {
    const agent = authoringAgent();
    const spec = buildInitAgentCommand(agent, buildInitPromptSpec(detectInitProjectContext(root, agent)));
    await runInitAgentCommand(spec, root, { timeoutMs: ANALYZE_TIMEOUT_MS });
  },
  register: (root) => {
    const project = manager.add(root);
    reloadRoutes();
    return { prefix: project.prefix, name: project.entry.name };
  },
};

async function apiAddProject(req: BunRequest): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  if (!isRecord(body) || typeof body.path !== "string" || body.path.trim() === "") {
    return errorResponse("Request body must be { path: string }", 400);
  }
  const inputPath = body.path.trim();
  if (!isGitRepo(inputPath)) return errorResponse(`Not a git repository: ${inputPath}`, 400);
  const root = projectRoot(inputPath);

  // Already served → register now, no setup job.
  const existing = manager.getByPath(root);
  if (existing) {
    return jsonResponse({ initializing: false, path: root, project: toProjectSummary(existing) });
  }

  // A setup is already in flight for this repo (double-click / second tab):
  // send the caller to the poller. Checked before `hasProjectConfig` because
  // setup writes `.webmux.yaml` mid-run — without this guard a second request
  // would see that half-written config and register from it before analysis
  // finishes, bypassing the enriched result and the phase UI.
  if (projectInitTracker.isActive(root)) {
    return jsonResponse({ initializing: true, path: root, project: null });
  }

  // Already a webmux project → register immediately.
  if (hasProjectConfig(root)) {
    const project = manager.add(root);
    reloadRoutes();
    return jsonResponse({ initializing: false, path: root, project: toProjectSummary(project) });
  }

  // No config → scaffold + analyze + register asynchronously; the client polls
  // `projectInits` for progress and the resulting prefix. runProjectInit sets
  // the first phase synchronously before its first await, so a concurrent
  // request observes `isActive` above without setting it here too.
  void runProjectInit(projectInitTracker, root, projectInitDeps);
  return jsonResponse({ initializing: true, path: root, project: null });
}

function apiListProjectInits(): Response {
  return jsonResponse({
    inits: projectInitTracker.list().map((s) => ({
      path: s.path,
      phase: s.phase,
      prefix: s.prefix,
      name: s.name,
      error: s.error,
    })),
  });
}

/** Run each open socket's per-project cleanup (tmux detach, agents unsubscribe)
 *  and close it. Must run BEFORE the app is removed — once `apps.delete` has
 *  happened the global close handler can no longer find the project's cleanup. */
function closeProjectSockets(prefix: string): void {
  const sockets = openSockets.get(prefix);
  if (!sockets) return;
  const app = apps.get(prefix);
  for (const ws of sockets) {
    void app?.wsHandlers.close(ws, 1001, "project removed");
    try {
      ws.close(1001, "project removed");
    } catch {
      // already closing — cleanup above already ran
    }
  }
  openSockets.delete(prefix);
}

async function apiRemoveProject(prefix: string): Promise<Response> {
  if (!apps.has(prefix)) return errorResponse("Project not found", 404);
  // Ordering matters: closeProjectSockets() runs the cleanup synchronously, then
  // manager.remove() → dispose() → apps.delete(prefix) also runs synchronously.
  // Bun fires the real `close` event for the sockets we just closed only after
  // this turn, by which point apps.delete has happened, so the global close
  // handler no-ops instead of double-running the cleanup. Keep these in order.
  closeProjectSockets(prefix);
  manager.remove(prefix);
  reloadRoutes();
  return jsonResponse({ ok: true });
}

/** Build the full route map: global hub endpoints plus every project's routes
 *  re-keyed under `/api/projects/${prefix}`. Rebuilt (via `server.reload`) on
 *  every add/remove so newly known projects are served immediately. */
function buildServeRoutes(): ProjectRoutes {
  const hubRoutes: ProjectRoutes = {
    [hubApiPaths.fetchProjects]: {
      GET: () => apiListProjects(),
      POST: (req) => catchingRoute("POST /api/projects", () => apiAddProject(req)),
    },
    [hubApiPaths.projectInits]: {
      GET: () => apiListProjectInits(),
    },
    [hubApiPaths.fetchAllProjectWorktrees]: {
      GET: (req) => catchingRoute("GET /api/projects/worktrees", () => apiListAllProjectWorktrees(req)),
    },
    [hubApiPaths.removeProject]: {
      DELETE: (req) => catchingRoute("DELETE /api/projects/:prefix", () => apiRemoveProject(decodeURIComponent(req.params.prefix))),
    },
    [hubApiPaths.streamNotifications]: {
      GET: () => notificationHub.stream(),
    },
    [hubApiPaths.fetchAgents]: {
      GET: () => jsonResponse({ agents: customAgentsStore.details() }),
      POST: (req) => catchingRoute("POST /api/agents", () => apiCreateAgent(req)),
    },
    [hubApiPaths.validateAgent]: {
      POST: (req) => catchingRoute("POST /api/agents/validate", () => apiValidateAgent(req)),
    },
    [hubApiPaths.updateAgent]: {
      PUT: (req) => {
        const parsed = parseAgentIdParam(req.params);
        if (!parsed.ok) return parsed.response;
        return catchingRoute(`PUT /api/agents/${parsed.data}`, () => apiUpdateAgent(parsed.data, req));
      },
      DELETE: (req) => {
        const parsed = parseAgentIdParam(req.params);
        if (!parsed.ok) return parsed.response;
        return catchingRoute(`DELETE /api/agents/${parsed.data}`, () => apiDeleteAgent(parsed.data));
      },
    },
  };
  return assembleServeRoutes(hubRoutes, apps.values());
}

async function globalFetch(req: Request): Promise<Response> {
  return serveUnmatchedRequest(req.method, new URL(req.url).pathname, STATIC_DIR, (prefix) => apps.has(prefix));
}

function trackSocket(ws: ServerWebSocket<WsData>): void {
  const prefix = ws.data.prefix;
  let sockets = openSockets.get(prefix);
  if (!sockets) {
    sockets = new Set();
    openSockets.set(prefix, sockets);
  }
  sockets.add(ws);
  // First socket for this project → it's being viewed.
  if (sockets.size === 1) manager.setActive(prefix, true);
}

function untrackSocket(ws: ServerWebSocket<WsData>): void {
  const prefix = ws.data.prefix;
  const sockets = openSockets.get(prefix);
  if (!sockets) return;
  sockets.delete(ws);
  if (sockets.size === 0) {
    openSockets.delete(prefix);
    manager.setActive(prefix, false);
  }
}

const globalWebsocket: WebSocketHandler<WsData> = {
  // WebSocket-specific timeout; keepalive pings prevent idle tab disconnects.
  idleTimeout: 255,
  sendPings: true,
  open(ws): void {
    trackSocket(ws);
    apps.get(ws.data.prefix)?.wsHandlers.open(ws);
  },
  message(ws, message): void | Promise<void> {
    return apps.get(ws.data.prefix)?.wsHandlers.message(ws, message);
  },
  close(ws, code, reason): void | Promise<void> {
    untrackSocket(ws);
    return apps.get(ws.data.prefix)?.wsHandlers.close(ws, code, reason);
  },
};

function startServer(port: number, routes: ProjectRoutes): Server<WsData> {
  return Bun.serve({
    port,
    idleTimeout: 255, // seconds; worktree removal can take >10s
    routes,
    fetch: globalFetch,
    websocket: globalWebsocket,
  });
}

/** Bind the HTTP server to `PORT`. webmux is one server per machine, so a bind
 *  conflict almost always means another webmux is already running — fail loudly
 *  rather than silently landing on a different port (which would just create a
 *  duplicate server). */
function bindServer(routes: ProjectRoutes): Server<WsData> {
  try {
    return startServer(PORT, routes);
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "EADDRINUSE") {
      log.error(`[serve] port ${PORT} is already in use — another webmux is likely running there. Stop it or pick another --port.`);
    }
    throw err;
  }
}

function reloadRoutes(): void {
  server.reload({ routes: buildServeRoutes(), fetch: globalFetch, websocket: globalWebsocket });
}

/** Add the current repo as a project when it is a webmux project (has a config
 *  file). Lets `webmux serve` inside a repo behave like today with zero setup.
 *  The auto-add is in-memory only (not persisted): with one shared
 *  `~/.webmux/projects.json`, persisting it would make every other running
 *  server reload — and double-serve — this repo on its next restart. Only an
 *  explicit `webmux project add` persists. */
function autoAddCwd(): void {
  const cwd = Bun.env.WEBMUX_PROJECT_DIR ?? process.cwd();
  if (!isGitRepo(cwd)) return;
  const repoRoot = projectRoot(cwd);
  if (!existsSync(join(repoRoot, ".webmux.yaml")) && !existsSync(join(repoRoot, ".webmux.local.yaml"))) return;
  try {
    manager.addEphemeral(repoRoot);
  } catch (err: unknown) {
    log.error(`[serve] failed to auto-add project ${repoRoot}: ${String(err)}`);
  }
}

// Bind first with just the hub routes (no projects materialized yet), then load
// projects and publish their routes via reloadRoutes().
server = bindServer(buildServeRoutes());
BOUND_PORT = actualPort(server, PORT);

manager = new ProjectManager({
  registry: createProjectsRegistry(),
  port: BOUND_PORT,
  createRuntime: ({ projectDir, port, prefix }) =>
    createWebmuxRuntime({ projectDir, port, prefix, portRegistrations: portRegistrationService, customAgents: customAgentsStore }),
  createLoops: (project): ProjectLoopController => {
    const app = createProjectApp(project.runtime, project.prefix);
    apps.set(project.prefix, app);
    notificationHub.addSource(project.runtime.runtimeNotifications);
    return {
      startLight: (): void => app.startLight(),
      stopLight: (): void => app.stopLight(),
      startHeavy: (): void => {},
      stopHeavy: (): void => {},
      dispose: (): void => {
        apps.delete(project.prefix);
        notificationHub.removeSource(project.prefix);
      },
    };
  },
});

// Ensure tmux server is running (needs at least one session to persist)
const tmuxCheck = Bun.spawnSync(["tmux", "list-sessions"], { stdout: "pipe", stderr: "pipe" });
if (tmuxCheck.exitCode !== 0) {
  Bun.spawnSync(["tmux", "new-session", "-d", "-s", "0"]);
  log.info("Started tmux session");
}
cleanupStaleSessions();

manager.loadPersisted();
autoAddCwd();
reloadRoutes();

// Ungated by dashboard activity: registrations must expire even when nobody watches.
startSerializedInterval(
  () => portRegistrationService.sweep().catch((err: unknown) => {
    log.error(`[port-registry] sweep error: ${err}`);
  }),
  15_000,
);

// Self-register so the CLI (host and sandbox containers) can discover this
// server's port.
instanceRegistry.register({ port: BOUND_PORT, pid: process.pid });
log.info(`[serve] registered instance port=${BOUND_PORT} projects=${manager.list().length}`);

function deregisterSelf(): void {
  try {
    instanceRegistry.deregister(BOUND_PORT, process.pid);
  } catch {
    // best effort
  }
}
process.on("SIGINT", () => { deregisterSelf(); process.exit(0); });
process.on("SIGTERM", () => { deregisterSelf(); process.exit(0); });
process.on("exit", deregisterSelf);

log.info(`Dev Dashboard API running at http://localhost:${BOUND_PORT}`);
const nets = networkInterfaces();
for (const addrs of Object.values(nets)) {
  for (const a of addrs ?? []) {
    if (a.family === "IPv4" && !a.internal) {
      log.info(`  Network: http://${a.address}:${BOUND_PORT}`);
    }
  }
}
