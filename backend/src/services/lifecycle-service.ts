import { projectApiPaths, type AgentMode } from "@webmux/api-contract";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { getAgentAdapter } from "../agents";
import { ensureAgentRuntimeArtifacts } from "../adapters/agent-runtime";
import type { CreateWorktreeMode, GitGateway, GitWorktreeEntry } from "../adapters/git";
import type { LifecycleHookRunner, RunLifecycleHookInput } from "../adapters/hooks";
import {
  buildControlEnvMap,
  buildRuntimeEnvMap,
  getWorktreeStoragePaths,
  loadDotenvLocal,
  readWorktreeMeta,
  writeControlEnv,
  writeRuntimeEnv,
  writeSystemPrompt,
  writeWorktreeMeta,
} from "../adapters/fs";
import { expandTemplate, getDefaultProfileName, isDockerProfile } from "../adapters/config";
import { hostSandboxUser, type DockerGateway } from "../adapters/docker";
import {
  buildExactWindowTarget,
  buildProjectSessionName,
  buildWorktreeParkingWindowName,
  buildWorktreeWindowName,
  isTmuxNoServerError,
  WM_PANE_ID_OPTION,
  type TmuxAgentPaneGateway,
  type TmuxGateway,
  type TmuxWindowSummary,
} from "../adapters/tmux";
import { captureNewSessionId, type SessionDiscoveryGateway } from "../adapters/session-discovery";
import type {
  AgentId,
  AgentKind,
  PaneTemplate,
  ProfileConfig,
  ProjectConfig,
  ProjectDefaultAgents,
  RuntimeKind,
} from "../domain/config";
import {
  agentSlotSizePct,
  effectiveAgentMode,
  planAgentModeSwitch,
  resolveCreateAgentMode,
  windowPaneTemplates,
} from "../domain/agent-mode";
import { findRootAgentPane } from "../domain/worktree-panes";
import {
  conversationSessionId,
  MODEL_CONFIG_ID,
  ROOT_TAB_ID,
  type JiraIssueLink,
  type WorktreeConversationMeta,
  type WorktreeMeta,
  type WorktreeTab,
} from "../domain/model";
import {
  activeTabId as readActiveTabId,
  appendTab,
  buildForkTab,
  findTab,
  listTabs,
  nextForkSeq,
  removeTab,
  rootTab,
  setActiveTab,
  updateTab,
  withTabs,
} from "./tab-logic";
import { isValidBranchName, isValidEnvKey } from "../domain/policies";
import type { AutoNameGenerator } from "./auto-name-service";
import {
  type AgentLaunchMode,
  buildAgentPaneCommand,
  buildDockerAgentPaneCommand,
  buildDockerShellCommand,
  buildManagedShellCommand,
} from "./agent-service";
import {
  acpAgentOf,
  buildAgentConversationMeta,
  conversationProvider,
  fileConfigChoices,
  readChosenModel,
} from "./acp-worktree-target";
import { getAgentDefinition, type AgentDefinition } from "./agent-registry";
import type { CustomAgentsStore } from "./custom-agents-store";
import type { GlobalSettingsStore } from "./global-settings-store";
import type { ReconciliationService } from "./reconciliation-service";
import { findWindow, labelWorktreeBranch, makeUnmanagedWorktreeId, resolveWorktreeId } from "./worktree-identity";
import { ensureSessionLayout, isWorktreeOpen, planSessionLayout } from "./session-service";
import { buildWebmuxCliSystemPrompt } from "./port-prompt";
import { ArchiveStateService } from "./archive-state-service";
import type { ResolvedWorktreeCreationProgress, WorktreeCreationProgress } from "./worktree-creation-service";
import {
  createManagedWorktree,
  initializeManagedWorktree,
  removeManagedWorktree,
  type InitializeManagedWorktreeResult,
} from "./worktree-service";
import { log } from "../lib/log";
import { generateFallbackBranchName } from "../lib/branch-name";

const MAX_WORKTREE_LABEL_LENGTH = 80;

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stringifyStartupEnvValue(value: string | boolean): string {
  return typeof value === "boolean" ? String(value) : value;
}

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

function normalizeWorktreeLabel(label: string | null): string | null {
  const trimmed = label?.trim() ?? "";
  if (!trimmed) return null;
  if (trimmed.length > MAX_WORKTREE_LABEL_LENGTH) {
    throw new LifecycleError(`Worktree label must be ${MAX_WORKTREE_LABEL_LENGTH} characters or fewer`, 400);
  }
  return trimmed;
}

function resolveCodexResumeConversationId(
  meta: WorktreeMeta,
  agent: AgentDefinition,
  launchMode: AgentLaunchMode,
): string | undefined {
  if (launchMode !== "resume") return undefined;
  if (meta.agentTerminalStale !== true) return undefined;
  if (agent.kind !== "builtin" || agent.implementation.agent !== "codex") return undefined;
  if (meta.conversation?.provider !== "codexAppServer") return undefined;
  return meta.conversation.threadId;
}

/** The session the worktree's chat ran on, for the TUI to resume; null when the chat never started one. */
function chatSessionIdFor(agent: AgentDefinition, meta: WorktreeMeta): string | null {
  const chatAgent = acpAgentOf(agent);
  return chatAgent && meta.conversation?.provider === conversationProvider(chatAgent)
    ? conversationSessionId(meta.conversation)
    : null;
}

/** The pane label of the profile's agent pane. */
function agentPaneLabel(profile: ProfileConfig): string {
  return profile.panes.find((pane) => pane.kind === "agent")?.id ?? "agent";
}

export interface CreateWorktreeTarget {
  branch: string;
  agent: AgentId;
}

export function prefixAgentBranch(agent: AgentId, branch: string): string {
  return `${agent}-${branch}`;
}

export function buildCreateWorktreeTargets<T extends { agent: AgentId }>(
  branch: string,
  entries: T[],
): Array<T & CreateWorktreeTarget> {
  if (entries.length <= 1) {
    return entries.map((entry) => ({ ...entry, branch }));
  }

  return entries.map((entry) => ({
    ...entry,
    branch: prefixAgentBranch(entry.agent, branch),
  }));
}

/** The agent ids a create request targets: `agents` when non-empty, else `agent`, else the default; trimmed and deduped. */
export function resolveSelectedAgentIds(
  input: { agent?: AgentId; agents?: AgentId[] },
  defaultAgent: AgentId,
): AgentId[] {
  const selectedAgents = input.agents && input.agents.length > 0 ? input.agents : [input.agent ?? defaultAgent];

  const dedupedAgentIds = [...new Set(selectedAgents.map((agent) => agent.trim()).filter((agent) => agent.length > 0))];
  if (dedupedAgentIds.length === 0) {
    throw new LifecycleError("At least one agent must be selected", 400);
  }
  return dedupedAgentIds;
}

/** The project's linked worktrees whose directory still exists (the main checkout and bare entries excluded). */
async function listLiveProjectWorktrees<T extends { path: string; bare: boolean }>(
  git: { listLiveWorktrees(cwd: string): Promise<T[]> },
  projectRoot: string,
): Promise<T[]> {
  const root = resolve(projectRoot);
  return (await git.listLiveWorktrees(root)).filter((entry) => !entry.bare && resolve(entry.path) !== root);
}

interface ResolvedLifecycleWorktree {
  entry: GitWorktreeEntry;
  branch: string;
  worktreeId: string;
  gitDir: string;
  meta: WorktreeMeta | null;
}

export type CreateWorktreeProgress = WorktreeCreationProgress;

export interface LifecycleServiceDependencies {
  projectRoot: string;
  controlBaseUrl: string;
  getControlToken: () => Promise<string>;
  config: ProjectConfig;
  readDefaultAgents(): ProjectDefaultAgents;
  /** The machine-wide custom agents, read live so edits apply to the next launch. */
  customAgents: Pick<CustomAgentsStore, "list">;
  /** The machine-wide settings, read live so a change applies to the next worktree. */
  globalSettings: Pick<GlobalSettingsStore, "get">;
  archiveState: ArchiveStateService;
  git: GitGateway;
  tmux: TmuxGateway;
  sessionDiscovery: SessionDiscoveryGateway;
  docker: DockerGateway;
  reconciliation: ReconciliationService;
  /** Agent-registered ports (`webmux port`); a removed worktree releases all of its own. */
  portRegistrations: { releaseWorktree(projectDir: string, worktreeId: string): void };
  /** Whether the worktree has a merged PR, which makes its commits safe to drop. */
  hasMergedPr: (worktreeId: string) => boolean;
  /** Clears the agent status left by the worktree's previous agent before a new one launches. */
  resetAgentLifecycle: (worktreeId: string) => void;
  hooks: LifecycleHookRunner;
  autoName: AutoNameGenerator;
  /** The agent pane a mode switch adds or removes. */
  agentPanes: TmuxAgentPaneGateway;
  /** Whether the TUI of the worktree's agent is at work (its hooks report it running). */
  isAgentRunning: (worktreeId: string) => boolean;
  /** Stops the job (the agent TUI) the shell of a pane runs, waiting for it to exit. */
  terminatePaneJob: (panePid: number) => Promise<boolean>;
  onCreateProgress?: (progress: CreateWorktreeProgress) => void | Promise<void>;
  onCreateFinished?: (worktreeId: string) => void | Promise<void>;
}

/** The worktrees' ACP chat sessions, as the lifecycle drives them. Bound by the project context once its
 *  session service exists ({@link LifecycleService.bindAgentChat}); until then nothing can chat. */
export interface LifecycleAgentChat {
  /** Whether `agent` can chat over ACP under `profile` (host runtime, an agent with an ACP adapter). */
  canChat(agent: AgentDefinition, profile: ProfileConfig): boolean;
  /** Why `agent`'s chat cannot start on this server (adapter or CLI missing or too old), or null. */
  chatBlocker(agent: AgentDefinition): Promise<string | null>;
  /** Whether the worktree's chat has a turn in flight. */
  isRunning(worktreeId: string): boolean;
  /** Cancel the turn in flight, kill the adapter's process group and wait for it to exit. */
  stop(worktreeId: string): Promise<void>;
  /** Send `text` as a chat turn, starting the session if needed; one that cannot be sent stays in the chat. */
  startTurn(worktreeId: string, text: string): void;
}

const NO_AGENT_CHAT: LifecycleAgentChat = {
  canChat: () => false,
  chatBlocker: async () => null,
  isRunning: () => false,
  stop: async () => {},
  startTurn: () => {},
};

export interface CreateLifecycleWorktreeInput {
  mode?: CreateWorktreeMode;
  branch?: string;
  baseBranch?: string;
  prompt?: string;
  profile?: string;
  agent?: AgentId;
  envOverrides?: Record<string, string>;
  /** How the agent runs; see `resolveCreateAgentMode` for the default. */
  agentMode?: AgentMode;
  /** The model a built-in agent runs on, as its CLI's `--model` takes it; its default without one. */
  model?: string;
  /** The Jira ticket the worktree is created from, saved in its metadata. */
  jiraIssue?: JiraIssueLink;
}

interface CreateLifecycleWorktreesInput extends Omit<CreateLifecycleWorktreeInput, "agent"> {
  agents?: AgentId[];
  agent?: AgentId;
  /** `model` for each of several agents. */
  models?: Record<AgentId, string>;
  /** Id of the primary worktree; generated when absent. */
  worktreeId?: string;
}

interface CreateLifecycleWorktreesResult {
  /** The created worktrees, primary first. */
  worktrees: Array<{ branch: string; worktreeId: string }>;
}

interface ResolvedCreateLifecycleWorktreeInput extends Omit<CreateLifecycleWorktreeInput, "mode" | "branch" | "agent"> {
  mode: CreateWorktreeMode;
  branch: string;
  agent: AgentId;
  worktreeId: string;
}

type PruneRemoval = "removed" | "reopened";

interface PruneWorktreesOptions {
  /** Only list the closed worktrees that would be removed. */
  dryRun?: boolean;
  /** Only consider these branches (the set confirmed from a dry run). */
  branches?: string[];
  /** Worktrees to leave alone (e.g. busy with another request). */
  skip?: (worktreeId: string) => boolean;
  /** Runs each removal, so the caller can guard it. */
  guardRemoval?: (worktreeId: string, branch: string, remove: () => Promise<PruneRemoval>) => Promise<PruneRemoval>;
}

export interface RemoveWorktreeOptions {
  /** Remove even when the worktree is dirty or has unpushed commits. */
  force?: boolean;
  /** Keep the branch after removing the worktree. */
  keepBranch?: boolean;
}

type RemovalBlocker = "dirty" | "unpushed";

interface PruneWorktreesResult {
  /** Branches removed, or with `dryRun` the ones that would be. */
  removedBranches: string[];
  /** Closed worktrees left alone: busy, dirty, unpushed, or reopened before their removal. */
  skipped: Array<{ branch: string; reason: string }>;
  failed: Array<{ branch: string; error: string }>;
}

export interface ListAvailableBranchesOptions {
  includeRemote?: boolean;
}

interface ExistingBranchResolution {
  startPoint?: string;
  deleteBranchOnRollback: boolean;
}

export class LifecycleError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** 409 for a worktree busy with another in-flight operation. */
export class WorktreeBusyError extends LifecycleError {
  constructor(message: string) {
    super(message, 409);
  }
}

export class LifecycleService {
  private agentChat: LifecycleAgentChat = NO_AGENT_CHAT;

  constructor(private readonly deps: LifecycleServiceDependencies) {}

  bindAgentChat(agentChat: LifecycleAgentChat): void {
    this.agentChat = agentChat;
  }

  getDefaultAgentSettings(): { defaultAgentId: AgentId; localDefaultAgentId: AgentId | null } {
    const { sharedDefaultAgentId, localDefaultAgentId } = this.deps.readDefaultAgents();
    const agents = this.deps.customAgents.list();
    const localAgent = localDefaultAgentId === null ? null : getAgentDefinition(agents, localDefaultAgentId);
    const defaultAgentId = localAgent?.id ?? getAgentDefinition(agents, sharedDefaultAgentId)?.id ?? "claude";
    return { defaultAgentId, localDefaultAgentId };
  }

  private runsInChat(resolved: ResolvedLifecycleWorktree): boolean {
    if (resolved.meta?.agentMode !== "chat") return false;
    const { profile } = this.resolveProfile(resolved.meta.profile);
    return this.agentModeOf(resolved.meta, this.resolveAgentDefinition(resolved.meta.agent), profile) === "chat";
  }

  /** The mode the worktree runs in now (see `effectiveAgentMode`). */
  private agentModeOf(meta: WorktreeMeta, agent: AgentDefinition, profile: ProfileConfig): AgentMode {
    return effectiveAgentMode(meta.agentMode, this.agentChat.canChat(agent, profile));
  }

  async createWorktrees(input: CreateLifecycleWorktreesInput): Promise<CreateLifecycleWorktreesResult> {
    const mode = input.mode ?? "new";
    const agentIds = this.resolveSelectedAgents(input);
    if (agentIds.length > 1 && mode === "existing") {
      throw new LifecycleError("Creating multiple agents is only supported for new worktrees", 400);
    }

    const models = this.resolveModels(input, agentIds);

    const pendingTargets = agentIds.map((agent, index) => ({
      agent,
      worktreeId: index === 0 && input.worktreeId ? input.worktreeId : randomUUID(),
    }));
    const reported = new Set<string>();
    try {
      const branch = await this.resolveBranch(input.branch, input.prompt, mode, () =>
        this.reportNamingBranch(reported, pendingTargets, input),
      );
      const targets = buildCreateWorktreeTargets(branch, pendingTargets).map((target) => ({
        ...input,
        mode,
        branch: target.branch,
        agent: target.agent,
        model: models[target.agent],
        worktreeId: target.worktreeId,
      }));
      const created: Array<{ branch: string; worktreeId: string }> = [];

      try {
        // Every target shows as a creating row with its branch as soon as the
        // branch is known, not only once the sequential loop reaches it.
        for (const target of targets) {
          reported.add(target.worktreeId);
          await this.reportCreateProgress({ ...this.createProgressBase(target), phase: "creating_worktree" });
        }
        for (const target of targets) {
          created.push(await this.createResolvedWorktree(target));
          reported.delete(target.worktreeId);
        }
      } catch (error) {
        const rollbackError = await this.rollbackCreatedWorktrees(created);
        if (rollbackError) {
          throw this.wrapOperationError(new Error(`${toErrorMessage(error)}; ${rollbackError}`));
        }
        throw this.wrapOperationError(error);
      }

      return { worktrees: created };
    } finally {
      await this.finishReported(reported);
    }
  }

  async createWorktree(input: CreateLifecycleWorktreeInput): Promise<{
    branch: string;
    worktreeId: string;
  }> {
    const mode = input.mode ?? "new";
    const worktreeId = randomUUID();
    const agent = this.resolveAgentDefinition(input.agent);
    const reported = new Set<string>();
    try {
      const branch = await this.resolveBranch(input.branch, input.prompt, mode, () =>
        this.reportNamingBranch(reported, [{ worktreeId, agent: agent.id }], input),
      );
      const created = await this.createResolvedWorktree({
        ...input,
        mode,
        branch,
        agent: agent.id,
        worktreeId,
      });
      reported.delete(worktreeId);
      return created;
    } finally {
      await this.finishReported(reported);
    }
  }

  async openWorktree(
    worktreeId: string,
    options: { prompt?: string; rebuildChatWindow?: boolean } = {},
  ): Promise<{
    branch: string;
    worktreeId: string;
  }> {
    try {
      const resolved = await this.resolveExistingWorktree(worktreeId);
      const { branch } = resolved;
      let initialized = resolved.meta
        ? await this.refreshManagedArtifacts(resolved)
        : await this.initializeUnmanagedWorktree(resolved);
      const { profileName, profile } = this.resolveProfile(initialized.meta.profile);
      const agent = this.resolveAgentDefinition(initialized.meta.agent);
      // A chat that cannot start falls back to terminal mode. A
      // TUI about to run makes the worktree terminal for good, even when it only runs because chat is off now:
      // turning chat back on must not add a chat to it.
      const storedMode = this.agentModeOf(initialized.meta, agent, profile);
      const chatBlocker = storedMode === "chat" ? await this.agentChat.chatBlocker(agent) : null;
      if (chatBlocker) log.warn(`[worktree:mode] branch=${branch} falls back to terminal mode: ${chatBlocker}`);
      const agentMode = chatBlocker ? "terminal" : storedMode;
      if (agentMode === "terminal" && initialized.meta.agentMode === "chat") {
        initialized = { ...initialized, meta: await this.leaveChatMode(resolved) };
      }
      const launchMode: AgentLaunchMode = resolved.meta && agent.capabilities.resume ? "resume" : "fresh";
      const resumeConversationId = resolveCodexResumeConversationId(initialized.meta, agent, launchMode);
      await ensureAgentRuntimeArtifacts({
        gitDir: initialized.paths.gitDir,
        worktreePath: resolved.entry.path,
      });

      // In chat mode there is no agent to restart: an open window holds only the profile's panes and
      // `webmux pane` panes, which a rebuild would kill. A profile change still rebuilds it.
      const sessionName = buildProjectSessionName(this.deps.projectRoot);
      const keepWindow =
        agentMode === "chat" &&
        options.rebuildChatWindow !== true &&
        findWindow(await this.listTmuxWindows(), sessionName, resolved.worktreeId, branch) !== null;
      let systemPromptPath: string | undefined;
      if (!keepWindow) {
        // Drop the windows found by id first: after an in-worktree branch rename they keep the
        // old name, which the new layout (named after the current branch) would not replace.
        await this.killWorktreeWindows(resolved.worktreeId, branch);
        systemPromptPath = await this.materializeRuntimeSession({
          branch,
          profileName,
          profile,
          agent,
          initialized,
          worktreePath: resolved.entry.path,
          launchMode,
          followUpPrompt: options.prompt,
          resumeConversationId,
          agentMode,
        });
      }

      if (initialized.meta.agentTerminalStale === true) {
        await writeWorktreeMeta(resolved.gitDir, {
          ...initialized.meta,
          agentTerminalStale: false,
        });
      }
      // Fork tabs only show in the agent slot, which chat mode does not have.
      if (agentMode === "terminal") {
        await this.restoreWorktreeTabs({
          branch,
          gitDir: resolved.gitDir,
          worktreePath: resolved.entry.path,
          profile,
          profileName,
          agent,
          runtimeEnvPath: initialized.paths.runtimeEnvPath,
          systemPromptPath,
        });
      }
      await this.deps.reconciliation.reconcile(this.deps.projectRoot, { force: true });
      if (agentMode === "chat" && options.prompt) this.agentChat.startTurn(resolved.worktreeId, options.prompt);

      return {
        branch,
        worktreeId: initialized.meta.worktreeId,
      };
    } catch (error) {
      throw this.wrapOperationError(error);
    }
  }

  async refreshAgentTerminal(worktreeId: string): Promise<{
    branch: string;
    worktreeId: string;
  }> {
    try {
      const resolved = await this.resolveExistingWorktree(worktreeId);
      const { branch } = resolved;
      if (!resolved.meta) {
        throw new LifecycleError(`Worktree ${branch} has no managed metadata to refresh`, 409);
      }

      let initialized = await this.refreshManagedArtifacts(resolved);
      const { profileName, profile } = this.resolveProfile(initialized.meta.profile);
      const agent = this.resolveAgentDefinition(initialized.meta.agent);
      if (this.agentModeOf(initialized.meta, agent, profile) === "chat") {
        throw new LifecycleError(`Worktree ${branch} runs in chat mode: it has no agent terminal to refresh`, 409);
      }
      if (agent.kind !== "builtin" || !agent.capabilities.conversationHistory) {
        throw new LifecycleError(
          "Refreshing the agent terminal is only available for agents with saved conversation history",
          409,
        );
      }

      const conversation = initialized.meta.conversation;
      const resumeConversationId =
        conversation?.provider === conversationProvider(agent.implementation.agent)
          ? conversationSessionId(conversation)
          : null;
      if (!resumeConversationId) {
        throw new LifecycleError(`No ${agent.label} conversation is available to refresh`, 409);
      }

      await ensureAgentRuntimeArtifacts({
        gitDir: initialized.paths.gitDir,
        worktreePath: resolved.entry.path,
      });

      // Chat is off for it (see `openWorktree`): the TUI makes it terminal for good.
      if (initialized.meta.agentMode === "chat") {
        initialized = { ...initialized, meta: await this.leaveChatMode(resolved) };
      }

      // Drop the windows found by id first: after an in-worktree branch rename they keep the
      // old name, which the new layout (named after the current branch) would not replace.
      await this.killWorktreeWindows(resolved.worktreeId, branch);
      const systemPromptPath = await this.materializeRuntimeSession({
        branch,
        profileName,
        profile,
        agent,
        initialized,
        worktreePath: resolved.entry.path,
        launchMode: "resume",
        resumeConversationId,
        agentMode: "terminal",
      });

      await writeWorktreeMeta(resolved.gitDir, {
        ...initialized.meta,
        agentTerminalStale: false,
      });
      // Rebuilding the agent pane recreated the worktree window, so any parked fork
      // panes (and the root.paneId stored in meta) are now stale. Rebuild parked tabs
      // and restore the active tab on-screen, same as the open path.
      await this.restoreWorktreeTabs({
        branch,
        gitDir: resolved.gitDir,
        worktreePath: resolved.entry.path,
        profile,
        profileName,
        agent,
        runtimeEnvPath: initialized.paths.runtimeEnvPath,
        systemPromptPath,
      });
      await this.deps.reconciliation.reconcile(this.deps.projectRoot, { force: true });

      return {
        branch,
        worktreeId: initialized.meta.worktreeId,
      };
    } catch (error) {
      throw this.wrapOperationError(error);
    }
  }

  async createWorktreeTab(worktreeId: string): Promise<{ tab: WorktreeTab }> {
    try {
      const ctx = await this.prepareTabContext(worktreeId);
      const rootSessionId = await this.ensureRootSessionId(ctx);
      if (!rootSessionId) {
        throw new LifecycleError(
          "The root session hasn't started yet — interact with it once before forking a tab",
          409,
        );
      }
      // ensureRootSessionId may have persisted root.sessionId; re-read for a fresh base.
      const meta = await this.readMetaOrThrow(ctx.resolved.gitDir);
      const seq = nextForkSeq(meta);
      // Claude and pi can pin the forked child id (deterministic); Codex self-assigns, so we capture it.
      const pinSessionId = getAgentAdapter(ctx.agentKind).supportsPinnedSessionId ? randomUUID() : undefined;
      const agentCommand = buildAgentPaneCommand({
        agent: ctx.agent,
        runtimeEnvPath: ctx.initialized.paths.runtimeEnvPath,
        repoRoot: this.deps.projectRoot,
        worktreePath: ctx.worktreePath,
        branch: ctx.branch,
        profileName: ctx.profileName,
        yolo: ctx.profile.yolo === true,
        model: await readChosenModel(ctx.resolved.gitDir),
        systemPromptPath: await this.writeLaunchSystemPrompt({
          profile: ctx.profile,
          initialized: ctx.initialized,
          agent: ctx.agent,
        }),
        launchMode: "fork",
        forkFromSessionId: rootSessionId,
        pinSessionId,
      });

      const visibleSlot = `${ctx.sessionName}:${ctx.windowName}.0`;
      // Record the currently-visible (active) tab's pane id before it gets parked by the swap.
      const outgoingActiveId = readActiveTabId(meta);
      const outgoingPaneId = await this.deps.tmux.getPaneId(visibleSlot);

      const before = await this.deps.sessionDiscovery.listSessionIds(ctx.agentKind, ctx.worktreePath);
      const paneId = await this.deps.tmux.createParkedPane({
        sessionName: ctx.sessionName,
        parkingWindow: ctx.parkingWindow,
        cwd: ctx.worktreePath,
        command: buildManagedShellCommand(ctx.initialized.paths.runtimeEnvPath),
        worktreeId: meta.worktreeId,
      });
      await this.deps.tmux.runCommand(paneId, agentCommand);
      const sessionId =
        pinSessionId ??
        (await captureNewSessionId(this.deps.sessionDiscovery, ctx.agentKind, ctx.worktreePath, before));

      const tab = buildForkTab({ seq, sessionId, paneId, createdAt: new Date().toISOString() });
      let nextMeta = appendTab(meta, tab); // makes the fork active
      nextMeta = updateTab(nextMeta, outgoingActiveId, { paneId: outgoingPaneId });
      await writeWorktreeMeta(ctx.resolved.gitDir, nextMeta);
      // A new fork becomes the active tab — bring it into the visible agent slot.
      await this.deps.tmux.swapPanes(paneId, visibleSlot);
      await this.deps.reconciliation.reconcile(this.deps.projectRoot, { force: true });
      return { tab };
    } catch (error) {
      throw this.wrapOperationError(error);
    }
  }

  async selectWorktreeTab(worktreeId: string, tabId: string): Promise<void> {
    try {
      const ctx = await this.prepareTabContext(worktreeId);
      const target = findTab(ctx.meta, tabId);
      if (!target) throw new LifecycleError(`Tab not found: ${tabId}`, 404);
      const outgoingActiveId = readActiveTabId(ctx.meta);
      if (outgoingActiveId === tabId) return;
      if (!target.paneId) throw new LifecycleError(`Tab ${tabId} has no live pane to show`, 409);
      const visibleSlot = `${ctx.sessionName}:${ctx.windowName}.0`;
      const outgoingPaneId = await this.deps.tmux.getPaneId(visibleSlot);
      await this.deps.tmux.swapPanes(target.paneId, visibleSlot);
      let nextMeta = updateTab(ctx.meta, outgoingActiveId, { paneId: outgoingPaneId });
      nextMeta = setActiveTab(nextMeta, tabId);
      await writeWorktreeMeta(ctx.resolved.gitDir, nextMeta);
      await this.deps.reconciliation.reconcile(this.deps.projectRoot, { force: true });
    } catch (error) {
      throw this.wrapOperationError(error);
    }
  }

  async deleteWorktreeTab(worktreeId: string, tabId: string): Promise<void> {
    try {
      const ctx = await this.prepareTabContext(worktreeId);
      const target = findTab(ctx.meta, tabId);
      if (!target) throw new LifecycleError(`Tab not found: ${tabId}`, 404);
      if (target.kind === "root") throw new LifecycleError("The root tab cannot be deleted", 400);

      const root = rootTab(ctx.meta);
      // If the deleted tab is on-screen, bring the root back into the visible slot first.
      // No need to recapture/persist root.paneId (unlike select/create): tmux swap-pane
      // moves pane *content* between slots while pane ids stay attached to their content,
      // so root.paneId remains valid after the swap.
      if (readActiveTabId(ctx.meta) === tabId && root?.paneId) {
        await this.deps.tmux.swapPanes(root.paneId, `${ctx.sessionName}:${ctx.windowName}.0`);
      }
      if (target.paneId) await this.deps.tmux.killPane(target.paneId);
      await writeWorktreeMeta(ctx.resolved.gitDir, removeTab(ctx.meta, tabId));
      await this.deps.reconciliation.reconcile(this.deps.projectRoot, { force: true });
    } catch (error) {
      throw this.wrapOperationError(error);
    }
  }

  private async readMetaOrThrow(gitDir: string): Promise<WorktreeMeta> {
    const meta = await readWorktreeMeta(gitDir);
    if (!meta) throw new LifecycleError("Worktree metadata is missing", 409);
    return meta;
  }

  private async prepareTabContext(worktreeId: string): Promise<{
    resolved: ResolvedLifecycleWorktree;
    branch: string;
    initialized: InitializeManagedWorktreeResult;
    meta: WorktreeMeta;
    worktreePath: string;
    agent: AgentDefinition;
    agentKind: AgentKind;
    profile: ProfileConfig;
    profileName: string;
    sessionName: string;
    windowName: string;
    parkingWindow: string;
  }> {
    const resolved = await this.resolveExistingWorktree(worktreeId);
    const { branch } = resolved;
    if (!resolved.meta) throw new LifecycleError(`Worktree ${branch} has no managed metadata`, 409);

    const sessionName = buildProjectSessionName(this.deps.projectRoot);
    const windows = await this.listTmuxWindows();
    const window = findWindow(windows, sessionName, worktreeId, branch);
    if (!window) {
      throw new LifecycleError(`Worktree ${branch} is not open`, 409);
    }
    const parkingWindow =
      findWindow(windows, sessionName, worktreeId, branch, "parking")?.windowName ??
      buildWorktreeParkingWindowName(branch);

    const { profileName, profile } = this.resolveProfile(resolved.meta.profile);
    if (profile.runtime === "docker") {
      throw new LifecycleError("Tabs are not supported for Docker worktrees", 409);
    }
    const agent = this.resolveAgentDefinition(resolved.meta.agent);
    if (agent.kind !== "builtin") {
      throw new LifecycleError("Tabs are only available for the built-in agents", 409);
    }
    if (this.agentModeOf(resolved.meta, agent, profile) === "chat") {
      throw new LifecycleError(`Tabs need terminal mode; switch with: webmux mode ${branch} terminal`, 409);
    }

    const initialized = await this.refreshManagedArtifacts(resolved);
    return {
      resolved,
      branch,
      initialized,
      meta: initialized.meta,
      worktreePath: resolved.entry.path,
      agent,
      agentKind: agent.implementation.agent,
      profile,
      profileName,
      sessionName,
      windowName: window.windowName,
      parkingWindow,
    };
  }

  /** Resolve the root tab's session id, discovering and persisting it on first use.
   *  Safe because at first fork the root is the only (or newest) session for the cwd. */
  private async ensureRootSessionId(ctx: {
    meta: WorktreeMeta;
    agentKind: AgentKind;
    worktreePath: string;
    resolved: ResolvedLifecycleWorktree;
  }): Promise<string | null> {
    const root = rootTab(ctx.meta);
    if (root?.sessionId) return root.sessionId;
    const discovered = (await this.deps.sessionDiscovery.listSessionIds(ctx.agentKind, ctx.worktreePath))[0] ?? null;
    if (discovered && root) {
      await writeWorktreeMeta(ctx.resolved.gitDir, updateTab(ctx.meta, root.tabId, { sessionId: discovered }));
    }
    return discovered;
  }

  /** Rebuild parked panes for persisted fork tabs after a worktree's window is recreated,
   *  recapture the (ephemeral) pane ids, and restore the previously active tab on-screen. */
  private async restoreWorktreeTabs(input: {
    branch: string;
    gitDir: string;
    worktreePath: string;
    profile: ProfileConfig;
    profileName: string;
    agent: AgentDefinition;
    runtimeEnvPath: string;
    systemPromptPath?: string;
  }): Promise<void> {
    if (input.profile.runtime === "docker") return;
    if (input.agent.kind !== "builtin") return;
    const meta = await readWorktreeMeta(input.gitDir);
    const root = meta ? rootTab(meta) : undefined;
    if (!meta || !root) return;
    // Nothing to rebuild for the common (root-only) case — leave the open path untouched.
    if (!listTabs(meta).some((tab) => tab.kind === "fork")) return;

    const sessionName = buildProjectSessionName(this.deps.projectRoot);
    const windows = await this.listTmuxWindows();
    const windowName = buildWorktreeWindowName(input.branch);
    const parkingWindow =
      findWindow(windows, sessionName, meta.worktreeId, input.branch, "parking")?.windowName ??
      buildWorktreeParkingWindowName(input.branch);
    // A parking window may still exist (e.g. the agent terminal was refreshed without a
    // full close/reopen): tear it down so we rebuild parked panes from a clean slate
    // instead of duplicating them. killWindow tolerates an absent window.
    await this.deps.tmux.killWindow(sessionName, parkingWindow);
    const visibleSlot = `${sessionName}:${windowName}.0`;
    // Capture the visible slot's pane id once: it is the root's on-screen pane and,
    // if a fork is restored on top, the swap target. Two reads could diverge.
    const visibleSlotPaneId = await this.deps.tmux.getPaneId(visibleSlot);

    const model = await readChosenModel(input.gitDir);
    const restored: WorktreeTab[] = [{ ...root, paneId: visibleSlotPaneId }];
    for (const fork of listTabs(meta).filter((tab) => tab.kind === "fork")) {
      if (!fork.sessionId) continue; // cannot resume an unknown session — drop it
      const command = buildAgentPaneCommand({
        agent: input.agent,
        runtimeEnvPath: input.runtimeEnvPath,
        repoRoot: this.deps.projectRoot,
        worktreePath: input.worktreePath,
        branch: input.branch,
        profileName: input.profileName,
        yolo: input.profile.yolo === true,
        model,
        systemPromptPath: input.systemPromptPath,
        launchMode: "resume",
        resumeConversationId: fork.sessionId,
      });
      const paneId = await this.deps.tmux.createParkedPane({
        sessionName,
        parkingWindow,
        cwd: input.worktreePath,
        command: buildManagedShellCommand(input.runtimeEnvPath),
        worktreeId: meta.worktreeId,
      });
      await this.deps.tmux.runCommand(paneId, command);
      restored.push({ ...fork, paneId });
    }

    let nextMeta = withTabs(meta, restored);
    const wantActive = readActiveTabId(meta);
    const activeTab = restored.find((tab) => tab.tabId === wantActive && tab.kind === "fork" && tab.paneId);
    if (activeTab?.paneId) {
      await this.deps.tmux.swapPanes(activeTab.paneId, visibleSlotPaneId);
      nextMeta = setActiveTab(nextMeta, activeTab.tabId);
    } else {
      nextMeta = setActiveTab(nextMeta, ROOT_TAB_ID);
    }
    await writeWorktreeMeta(input.gitDir, nextMeta);
  }

  async closeWorktree(worktreeId: string): Promise<void> {
    try {
      const resolved = await this.resolveExistingWorktree(worktreeId);
      await this.closeWorktreeWindows(resolved);
    } catch (error) {
      throw this.wrapOperationError(error);
    }
  }

  /** Without `force`, refuses (409) a worktree that is dirty or has unpushed commits. */
  async removeWorktree(worktreeId: string, options: RemoveWorktreeOptions = {}): Promise<{ branchDeleted: boolean }> {
    try {
      const resolved = await this.resolveExistingWorktree(worktreeId);
      if (!options.force) {
        const blocker = await this.findRemovalBlocker(resolved);
        if (blocker === "dirty") {
          throw new LifecycleError(
            `Worktree ${resolved.branch} has uncommitted changes; use --force to remove it anyway`,
            409,
          );
        }
        if (blocker === "unpushed") {
          throw new LifecycleError(
            `Worktree ${resolved.branch} has unpushed commits; use --force to remove it anyway`,
            409,
          );
        }
      }
      return await this.removeResolvedWorktree(resolved, { keepBranch: options.keepBranch === true });
    } catch (error) {
      throw this.wrapOperationError(error);
    }
  }

  async pruneWorktrees(options: PruneWorktreesOptions = {}): Promise<PruneWorktreesResult> {
    try {
      const sessionName = buildProjectSessionName(this.deps.projectRoot);
      // A chat worktree has no window while it has no pane: its window says nothing of whether it is open.
      const isClosed = (windows: TmuxWindowSummary[], resolved: ResolvedLifecycleWorktree): boolean =>
        !this.runsInChat(resolved) && !findWindow(windows, sessionName, resolved.worktreeId, resolved.branch);
      const confirmed = options.branches ? new Set(options.branches) : null;
      const windows = await this.listTmuxWindowsOrThrow();
      const closed = (await this.resolveAllWorktrees()).filter(
        (resolved) => isClosed(windows, resolved) && (!confirmed || confirmed.has(resolved.branch)),
      );

      const result: PruneWorktreesResult = { removedBranches: [], skipped: [], failed: [] };
      const guardRemoval = options.guardRemoval ?? ((_worktreeId, _branch, remove) => remove());
      for (const resolved of closed) {
        const { worktreeId, branch } = resolved;
        if (options.skip?.(worktreeId)) {
          result.skipped.push({ branch, reason: "busy" });
          continue;
        }
        try {
          const blocker = await this.findRemovalBlocker(resolved);
          if (blocker) {
            result.skipped.push({ branch, reason: blocker });
            continue;
          }
        } catch (error) {
          result.failed.push({ branch, error: toErrorMessage(error) });
          continue;
        }
        if (options.dryRun) {
          result.removedBranches.push(branch);
          continue;
        }
        try {
          // The worktree may have been reopened since the windows were listed.
          const removal = await guardRemoval(worktreeId, branch, async () => {
            if (!isClosed(await this.listTmuxWindowsOrThrow(), resolved)) return "reopened";
            await this.removeResolvedWorktree(resolved);
            return "removed";
          });
          if (removal === "removed") result.removedBranches.push(branch);
          else result.skipped.push({ branch, reason: "reopened" });
        } catch (error) {
          if (error instanceof WorktreeBusyError) result.skipped.push({ branch, reason: "busy" });
          else result.failed.push({ branch, error: toErrorMessage(error) });
        }
      }

      return result;
    } catch (error) {
      throw this.wrapOperationError(error);
    }
  }

  async setWorktreeArchived(worktreeId: string, archived: boolean): Promise<void> {
    try {
      const resolved = await this.resolveExistingWorktree(worktreeId);
      if (archived) {
        await this.closeWorktreeWindows(resolved);
      }
      await this.updateWorktreeArchivedState(resolved.entry.path, archived);
    } catch (error) {
      throw this.wrapOperationError(error);
    }
  }

  async setWorktreeLabel(worktreeId: string, label: string | null): Promise<{ label: string | null }> {
    try {
      const normalizedLabel = normalizeWorktreeLabel(label);
      const resolved = await this.resolveExistingWorktree(worktreeId);
      if (!resolved.meta) {
        throw new LifecycleError(`Worktree ${resolved.branch} has no managed metadata to label`, 409);
      }
      const nextMeta = this.withUpdatedLabel(resolved.meta, normalizedLabel);
      await writeWorktreeMeta(resolved.gitDir, nextMeta);
      await this.deps.reconciliation.reconcile(this.deps.projectRoot, { force: true });
      return { label: normalizedLabel };
    } catch (error) {
      throw this.wrapOperationError(error);
    }
  }

  /** Switch a worktree to another profile. When the worktree is open its tmux
   *  window is rebuilt from the new profile's pane templates (resuming the agent
   *  conversation); when it is closed the new profile applies on the next open. */
  async setWorktreeProfile(
    worktreeId: string,
    profileName: string,
  ): Promise<{
    profile: string;
    restarted: boolean;
  }> {
    try {
      const resolved = await this.resolveExistingWorktree(worktreeId);
      const { branch } = resolved;
      if (!resolved.meta) {
        throw new LifecycleError(`Worktree ${branch} has no managed metadata to reprofile`, 409);
      }
      const { profileName: nextProfileName, profile } = this.resolveProfile(profileName);
      const wasOpen = await isWorktreeOpen(this.deps.tmux, this.deps.projectRoot, branch);
      if (resolved.meta.profile === nextProfileName) {
        return { profile: nextProfileName, restarted: false };
      }

      // Containers are keyed by branch and reused on launch, so a worktree leaving
      // its docker profile — for host or for another image — needs a teardown first.
      if (resolved.meta.runtime === "docker") {
        await this.deps.docker.removeContainer(branch);
      }
      // The new profile may not chat; a chat session restarts on demand under it otherwise.
      await this.agentChat.stop(worktreeId);

      await writeWorktreeMeta(resolved.gitDir, {
        ...resolved.meta,
        profile: nextProfileName,
        runtime: profile.runtime,
      });

      if (wasOpen) {
        await this.openWorktree(worktreeId, { rebuildChatWindow: true });
      } else {
        await this.deps.reconciliation.reconcile(this.deps.projectRoot, { force: true });
      }

      return { profile: nextProfileName, restarted: wasOpen };
    } catch (error) {
      throw this.wrapOperationError(error);
    }
  }

  /** Switch how the worktree's agent runs. To terminal: stop the ACP adapter, then start
   *  the TUI on the same session in a new agent pane (the window is created if needed). To chat: stop the
   *  TUI and remove its pane; the adapter starts on demand. A busy agent is only stopped with `interrupt`. */
  async setAgentMode(
    worktreeId: string,
    mode: AgentMode,
    options: { interrupt?: boolean } = {},
  ): Promise<{ mode: AgentMode; changed: boolean }> {
    try {
      const resolved = await this.resolveExistingWorktree(worktreeId);
      if (!resolved.meta) {
        throw new LifecycleError(`Worktree ${resolved.branch} has no managed metadata`, 409);
      }
      const { profileName, profile } = this.resolveProfile(resolved.meta.profile);
      const agent = this.resolveAgentDefinition(resolved.meta.agent);
      const canChat = this.agentChat.canChat(agent, profile);
      const current = effectiveAgentMode(resolved.meta.agentMode, canChat);
      if (mode === "chat" && current !== "chat" && canChat) await this.assertChatCanStart(agent);
      const plan = planAgentModeSwitch({
        current,
        target: mode,
        canChat,
        agentBusy: current === "chat" ? this.agentChat.isRunning(worktreeId) : this.deps.isAgentRunning(worktreeId),
        interrupt: options.interrupt === true,
      });
      if (plan.kind === "unchanged") return { mode, changed: false };
      if (plan.kind === "refused") throw new LifecycleError(plan.error, 409);

      log.info(`[worktree:mode] branch=${resolved.branch} ${plan.from}->${plan.to} stopBusy=${plan.stopBusyAgent}`);
      if (plan.to === "terminal") {
        await this.switchToTerminal(resolved, { agent, profile, profileName });
      } else {
        await this.switchToChat(resolved, { agent, profile });
      }
      await this.deps.reconciliation.reconcile(this.deps.projectRoot, { force: true });
      return { mode, changed: true };
    } catch (error) {
      throw this.wrapOperationError(error);
    }
  }

  private async assertChatCanStart(agent: AgentDefinition): Promise<void> {
    const blocker = await this.agentChat.chatBlocker(agent);
    if (blocker) throw new LifecycleError(blocker, 409);
  }

  private async switchToTerminal(
    resolved: ResolvedLifecycleWorktree,
    target: { agent: AgentDefinition; profile: ProfileConfig; profileName: string },
  ): Promise<void> {
    const { agent, profile, profileName } = target;
    const { worktreeId, branch, gitDir } = resolved;
    const worktreePath = resolved.entry.path;
    // Store terminal mode first, so no chat session starts while the TUI comes up; then the adapter's
    // process group is gone before the TUI loads the session.
    await this.leaveChatMode(resolved);
    // Re-read: the session saved its id into the meta while it ran, writing back the mode it had read.
    const meta: WorktreeMeta = { ...(await this.readMetaOrThrow(gitDir)), agentMode: "terminal" };
    await writeWorktreeMeta(gitDir, meta);
    const initialized = await this.refreshManagedArtifactsFromMeta({ gitDir, meta, worktreePath });
    await ensureAgentRuntimeArtifacts({ gitDir, worktreePath });
    const resumeConversationId = chatSessionIdFor(agent, meta) ?? undefined;
    const launchMode: AgentLaunchMode = resumeConversationId ? "resume" : "fresh";

    const sessionName = buildProjectSessionName(this.deps.projectRoot);
    const window = findWindow(await this.listTmuxWindows(), sessionName, worktreeId, branch);
    if (!window) {
      const systemPromptPath = await this.materializeRuntimeSession({
        branch,
        profileName,
        profile,
        agent,
        initialized,
        worktreePath,
        launchMode,
        resumeConversationId,
        agentMode: "terminal",
      });
      await this.restoreWorktreeTabs({
        branch,
        gitDir,
        worktreePath,
        profile,
        profileName,
        agent,
        runtimeEnvPath: initialized.paths.runtimeEnvPath,
        systemPromptPath,
      });
      return;
    }

    // The window holds the profile's other panes and `webmux pane` panes: put the agent pane back at its
    // left edge rather than rebuilding the window, which would kill them.
    this.deps.resetAgentLifecycle(worktreeId);
    const systemPromptPath = await this.writeLaunchSystemPrompt({ profile, initialized, agent });
    const agentCommand = buildAgentPaneCommand({
      agent,
      runtimeEnvPath: initialized.paths.runtimeEnvPath,
      repoRoot: this.deps.projectRoot,
      worktreePath,
      branch,
      profileName,
      yolo: profile.yolo === true,
      model: await readChosenModel(gitDir),
      systemPromptPath,
      launchMode,
      resumeConversationId,
    });
    const paneId = await this.deps.agentPanes.splitLeftEdgePane({
      target: buildExactWindowTarget(sessionName, window.windowName),
      sizePct: agentSlotSizePct(profile.panes),
      cwd: worktreePath,
      command: buildManagedShellCommand(initialized.paths.runtimeEnvPath),
    });
    await this.deps.tmux.batch((tmux) => {
      tmux.setPaneOption(paneId, WM_PANE_ID_OPTION, agentPaneLabel(profile));
      tmux.runCommand(paneId, agentCommand);
      tmux.selectPane(paneId);
    });
    await writeWorktreeMeta(gitDir, setActiveTab(updateTab(meta, ROOT_TAB_ID, { paneId }), ROOT_TAB_ID));
  }

  private async switchToChat(
    resolved: ResolvedLifecycleWorktree,
    target: { agent: AgentDefinition; profile: ProfileConfig },
  ): Promise<void> {
    const { agent, profile } = target;
    const { worktreeId, branch, gitDir } = resolved;
    const meta = await this.readMetaOrThrow(gitDir);
    const sessionName = buildProjectSessionName(this.deps.projectRoot);
    const window = findWindow(await this.listTmuxWindows(), sessionName, worktreeId, branch);
    if (window) {
      const windowTarget = buildExactWindowTarget(sessionName, window.windowName);
      // A fork tab on screen holds the agent slot: bring the root back first (pane ids follow their content).
      const root = rootTab(meta);
      if (readActiveTabId(meta) !== ROOT_TAB_ID && root?.paneId) {
        await this.deps.tmux.swapPanes(root.paneId, `${sessionName}:${window.windowName}.0`);
      }
      const panes = (await this.deps.agentPanes.listPanes(windowTarget)) ?? [];
      const agentIndex = profile.panes.findIndex((pane) => pane.kind === "agent");
      const slot = findRootAgentPane(panes, agentPaneLabel(profile), agentIndex === -1 ? null : agentIndex);
      if (slot) {
        // Wait for the TUI to exit before anything loads its session; the last pane takes its window.
        if (!slot.dead && !(await this.deps.terminatePaneJob(slot.pid))) {
          log.warn(`[worktree:mode] branch=${branch} agent processes survived SIGKILL`);
        }
        await this.deps.tmux.killPane(slot.paneId);
      }
    }
    // Status now comes from the ACP stream.
    this.deps.resetAgentLifecycle(worktreeId);
    const conversation = await this.latestRootConversation(agent, meta, resolved.entry.path);
    await writeWorktreeMeta(
      gitDir,
      setActiveTab({ ...meta, ...(conversation ? { conversation } : {}), agentMode: "chat" }, ROOT_TAB_ID),
    );
  }

  /** The session the root TUI wrote last, for the chat to load: the TUI may have left the one the chat ran
   *  on (`/clear`, a new session). The newest session of the worktree that no fork tab owns. */
  private async latestRootConversation(
    agent: AgentDefinition,
    meta: WorktreeMeta,
    worktreePath: string,
  ): Promise<WorktreeConversationMeta | null> {
    const chatAgent = acpAgentOf(agent);
    if (!chatAgent) return null;
    const forkSessions = new Set(meta.tabs?.filter((tab) => tab.kind === "fork").map((tab) => tab.sessionId));
    const sessionIds = await this.deps.sessionDiscovery.listSessionIds(chatAgent, worktreePath);
    const latest = sessionIds.find((sessionId) => !forkSessions.has(sessionId));
    return latest ? buildAgentConversationMeta(chatAgent, latest, worktreePath, new Date()) : null;
  }

  /** Store terminal mode for a worktree whose TUI is about to run, then stop its chat session. The meta is
   *  written first: the chat refuses to start for a worktree whose stored mode is not chat, so a chat
   *  request racing this cannot start a session next to the TUI. Returns the meta written. */
  private async leaveChatMode(resolved: ResolvedLifecycleWorktree): Promise<WorktreeMeta> {
    const meta: WorktreeMeta = { ...(await this.readMetaOrThrow(resolved.gitDir)), agentMode: "terminal" };
    await writeWorktreeMeta(resolved.gitDir, meta);
    await this.agentChat.stop(resolved.worktreeId);
    return meta;
  }

  async listAvailableBranches(options: ListAvailableBranchesOptions = {}): Promise<Array<{ name: string }>> {
    const localBranches = (await this.listLocalBranches()).filter((branch) => isValidBranchName(branch));
    const remoteBranches = options.includeRemote
      ? (await this.listRemoteBranches()).filter((branch) => isValidBranchName(branch))
      : [];
    const checkedOutBranches = await this.listCheckedOutBranches();

    const allBranches = [...new Set([...localBranches, ...remoteBranches])];

    return allBranches
      .filter((branch) => !checkedOutBranches.has(branch))
      .sort((left, right) => left.localeCompare(right))
      .map((name) => ({ name }));
  }

  async listBaseBranches(): Promise<Array<{ name: string }>> {
    return (await this.listLocalBranches())
      .filter((branch) => isValidBranchName(branch))
      .sort((left, right) => left.localeCompare(right))
      .map((name) => ({ name }));
  }

  private async resolveBranch(
    rawBranch: string | undefined,
    prompt: string | undefined,
    mode: CreateWorktreeMode,
    onNaming: () => Promise<void>,
  ): Promise<string> {
    const explicitBranch = rawBranch?.trim();
    const branch =
      mode === "existing"
        ? explicitBranch
        : explicitBranch || (await this.generateAutoName(prompt, onNaming)) || generateFallbackBranchName();
    if (!branch) {
      throw new LifecycleError("Existing branch is required", 400);
    }
    if (!isValidBranchName(branch)) {
      throw new LifecycleError(`Invalid branch name: ${branch}`, 400);
    }
    return branch;
  }

  private async generateAutoName(prompt: string | undefined, onNaming: () => Promise<void>): Promise<string | null> {
    if (!this.deps.config.autoName || !prompt?.trim()) {
      return null;
    }
    await onNaming();
    try {
      return await this.deps.autoName.generateBranchName(this.deps.config.autoName, prompt);
    } catch (error) {
      log.warn(
        `[auto-name] failed, using fallback branch name: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async resolveBranchAvailability(branch: string, mode: CreateWorktreeMode): Promise<ExistingBranchResolution> {
    const localBranches = new Set(await this.listLocalBranches());
    if (mode === "new") {
      if (localBranches.has(branch)) {
        throw new LifecycleError(`Branch already exists: ${branch}`, 409);
      }
      return { deleteBranchOnRollback: false };
    }

    if (localBranches.has(branch)) {
      if ((await this.listCheckedOutBranches()).has(branch)) {
        throw new LifecycleError(`Branch already has a worktree: ${branch}`, 409);
      }
      return { deleteBranchOnRollback: false };
    }

    const remoteBranches = new Set(await this.listRemoteBranches());
    if (!remoteBranches.has(branch)) {
      throw new LifecycleError(`Branch not found: ${branch}`, 404);
    }

    return {
      startPoint: `origin/${branch}`,
      deleteBranchOnRollback: true,
    };
  }

  private resolveProfile(profileName: string | undefined): {
    profileName: string;
    profile: ProfileConfig;
  } {
    const name = profileName ?? getDefaultProfileName(this.deps.config);
    const profile = this.deps.config.profiles[name];
    if (!profile) {
      throw new LifecycleError(`Unknown profile: ${name}`, 400);
    }
    return {
      profileName: name,
      profile,
    };
  }

  private resolveAgentDefinition(agentId: AgentId | undefined): AgentDefinition {
    const resolvedAgentId = agentId ?? this.getDefaultAgentSettings().defaultAgentId;
    const agent = getAgentDefinition(this.deps.customAgents.list(), resolvedAgentId);
    if (!agent) {
      throw new LifecycleError(`Unknown agent: ${resolvedAgentId}`, 400);
    }
    return agent;
  }

  private resolveSelectedAgents(input: CreateLifecycleWorktreesInput): AgentId[] {
    return this.selectAgentIds(input).map((agentId) => this.resolveAgentDefinition(agentId).id);
  }

  /** The model asked for each agent. Each must go to a selected agent whose command webmux builds. */
  private resolveModels(
    input: Pick<CreateLifecycleWorktreesInput, "model" | "models">,
    agentIds: AgentId[],
  ): Record<AgentId, string> {
    if (input.model && agentIds.length > 1) {
      throw new LifecycleError("With several agents, name the agent each model is for", 400);
    }
    const models = input.model ? { [agentIds[0]]: input.model } : (input.models ?? {});
    for (const agentId of Object.keys(models)) {
      if (!agentIds.includes(agentId)) {
        throw new LifecycleError(`A model was given for ${agentId}, which is not a selected agent`, 400);
      }
      if (this.resolveAgentDefinition(agentId).kind !== "builtin") {
        throw new LifecycleError(`${agentId} is a custom agent: set its model in its start command`, 400);
      }
    }
    return models;
  }

  selectAgentIds(input: Pick<CreateLifecycleWorktreesInput, "agent" | "agents">): AgentId[] {
    return resolveSelectedAgentIds(input, this.getDefaultAgentSettings().defaultAgentId);
  }

  private async buildStartupEnvValues(
    envOverrides: Record<string, string> | undefined,
  ): Promise<Record<string, string>> {
    const startupEnvValues = Object.fromEntries(
      Object.entries(this.deps.config.startupEnvs).map(([key, value]) => [key, stringifyStartupEnvValue(value)]),
    );

    for (const [key, value] of Object.entries(envOverrides ?? {})) {
      if (!isValidEnvKey(key)) {
        throw new LifecycleError(`Invalid env override key: ${key}`, 400);
      }
      startupEnvValues[key] = value;
    }

    return startupEnvValues;
  }

  private resolveWorktreePath(branch: string): string {
    return resolve(this.deps.projectRoot, this.deps.config.workspace.worktreeRoot, branch);
  }

  private listLocalBranches(): Promise<string[]> {
    return this.deps.git.listLocalBranches(resolve(this.deps.projectRoot));
  }

  private listRemoteBranches(): Promise<string[]> {
    return this.deps.git.listRemoteBranches(resolve(this.deps.projectRoot));
  }

  private async listCheckedOutBranches(): Promise<Set<string>> {
    // Raw listWorktrees on purpose: a stale registration still holds its branch
    // in git's view, so it must continue to block branch reuse. Switching this
    // to listLiveWorktrees would falsely report the branch as free.
    return new Set(
      (await this.deps.git.listWorktrees(resolve(this.deps.projectRoot)))
        .filter((entry): entry is GitWorktreeEntry & { branch: string } => !entry.bare && entry.branch !== null)
        .map((entry) => entry.branch),
    );
  }

  private listProjectWorktrees(): Promise<GitWorktreeEntry[]> {
    return listLiveProjectWorktrees(this.deps.git, this.deps.projectRoot);
  }

  private async resolveExistingWorktree(worktreeId: string): Promise<ResolvedLifecycleWorktree> {
    const resolved = (await this.resolveAllWorktrees()).find((candidate) => candidate.worktreeId === worktreeId);
    if (!resolved) throw new LifecycleError(`Worktree not found: ${worktreeId}`, 404);
    return resolved;
  }

  private async resolveAllWorktrees(): Promise<ResolvedLifecycleWorktree[]> {
    const entries = (await this.listProjectWorktrees()).sort((left, right) =>
      (left.branch ?? left.path).localeCompare(right.branch ?? right.path),
    );

    return await Promise.all(
      entries.map(async (entry) => {
        const gitDir = await this.deps.git.resolveWorktreeGitDir(entry.path);
        const meta = await readWorktreeMeta(gitDir);
        return {
          entry,
          branch: labelWorktreeBranch(entry, meta?.branch ?? null),
          worktreeId: resolveWorktreeId(meta, entry.path),
          gitDir,
          meta,
        };
      }),
    );
  }

  private async initializeUnmanagedWorktree(
    resolved: ResolvedLifecycleWorktree,
  ): Promise<InitializeManagedWorktreeResult> {
    const { profileName, profile } = this.resolveProfile(undefined);

    const dotenvValues = await loadDotenvLocal(resolved.entry.path);
    return initializeManagedWorktree({
      gitDir: resolved.gitDir,
      worktreeId: makeUnmanagedWorktreeId(resolved.entry.path),
      branch: resolved.branch,
      profile: profileName,
      agent: this.getDefaultAgentSettings().defaultAgentId,
      runtime: profile.runtime,
      startupEnvValues: await this.buildStartupEnvValues(undefined),
      runtimeEnvExtras: { WEBMUX_WORKTREE_PATH: resolved.entry.path },
      dotenvValues,
      ...(await this.controlEnvFields()),
    });
  }

  private async refreshManagedArtifacts(resolved: ResolvedLifecycleWorktree): Promise<InitializeManagedWorktreeResult> {
    if (!resolved.meta) {
      throw new Error("Missing managed metadata");
    }

    return await this.refreshManagedArtifactsFromMeta({
      gitDir: resolved.gitDir,
      meta: resolved.meta,
      worktreePath: resolved.entry.path,
    });
  }

  private async refreshManagedArtifactsFromMeta(input: {
    gitDir: string;
    meta: WorktreeMeta;
    worktreePath: string;
  }): Promise<InitializeManagedWorktreeResult> {
    const dotenvValues = await loadDotenvLocal(input.worktreePath);
    const runtimeEnv = buildRuntimeEnvMap(
      input.meta,
      {
        WEBMUX_WORKTREE_PATH: input.worktreePath,
      },
      dotenvValues,
    );
    await writeRuntimeEnv(input.gitDir, runtimeEnv);

    const controlEnv = buildControlEnvMap({
      controlUrl: this.controlUrl(),
      controlToken: await this.deps.getControlToken(),
      worktreeId: input.meta.worktreeId,
      branch: input.meta.branch,
    });
    await writeControlEnv(input.gitDir, controlEnv);

    return {
      meta: input.meta,
      paths: getWorktreeStoragePaths(input.gitDir),
      runtimeEnv,
      controlEnv,
    };
  }

  private async updateWorktreeArchivedState(path: string, archived: boolean): Promise<void> {
    await this.deps.archiveState.setArchived(path, archived);
  }

  private withUpdatedLabel(meta: WorktreeMeta, label: string | null): WorktreeMeta {
    const nextMeta: WorktreeMeta = { ...meta };
    if (label) {
      nextMeta.label = label;
    } else {
      delete nextMeta.label;
    }
    return nextMeta;
  }

  private async listTmuxWindows(): Promise<TmuxWindowSummary[]> {
    try {
      return await this.deps.tmux.listWindows();
    } catch {
      return [];
    }
  }

  /** Like `listTmuxWindows`, but only a missing tmux server means no windows; other errors throw. */
  private async listTmuxWindowsOrThrow(): Promise<TmuxWindowSummary[]> {
    try {
      return await this.deps.tmux.listWindows();
    } catch (error) {
      if (isTmuxNoServerError(toErrorMessage(error))) return [];
      throw error;
    }
  }

  /** Tear down a worktree's tmux windows: the main agent window and the hidden
   *  parking window that holds its forked tab panes. Windows are found by the worktree
   *  id they are stamped with, so this still works after the branch (and so the name
   *  webmux would give the window) changed; only a window not stamped yet is found by name. */
  private async killWorktreeWindows(worktreeId: string, branch: string): Promise<void> {
    const sessionName = buildProjectSessionName(this.deps.projectRoot);
    const windows = await this.listTmuxWindows();
    for (const role of ["main", "parking"] as const) {
      const window = findWindow(windows, sessionName, worktreeId, branch, role);
      if (window) await this.deps.tmux.killWindow(sessionName, window.windowName);
    }
  }

  private async closeWorktreeWindows(resolved: ResolvedLifecycleWorktree): Promise<void> {
    await this.agentChat.stop(resolved.worktreeId);
    await this.killWorktreeWindows(resolved.worktreeId, resolved.branch);
    await this.deps.reconciliation.reconcile(this.deps.projectRoot, { force: true });
  }

  // Prompts are split into two fields at the type level to prevent the bug
  // PR #116 fixed (creation prompt accidentally re-firing on a worktree
  // re-open). `creationPrompt` is only honored on `fresh` launches;
  // `followUpPrompt` is only honored on `resume`. The build layer picks the
  // right one based on `launchMode`.
  private async materializeRuntimeSession(input: {
    branch: string;
    profileName: string;
    profile: ProfileConfig;
    agent: AgentDefinition;
    initialized: InitializeManagedWorktreeResult;
    worktreePath: string;
    creationPrompt?: string;
    followUpPrompt?: string;
    launchMode: AgentLaunchMode;
    resumeConversationId?: string;
    agentMode: AgentMode;
  }): Promise<string> {
    this.deps.resetAgentLifecycle(input.initialized.meta.worktreeId);
    const systemPromptPath = await this.writeLaunchSystemPrompt(input);
    const model = await readChosenModel(input.initialized.paths.gitDir);
    if (isDockerProfile(input.profile)) {
      const containerName = await this.deps.docker.launchContainer({
        branch: input.branch,
        wtDir: input.worktreePath,
        mainRepoDir: this.deps.projectRoot,
        sandboxConfig: input.profile,
        runtimeEnv: input.initialized.runtimeEnv,
      });
      await ensureSessionLayout(
        this.deps.tmux,
        this.buildSessionLayout({
          branch: input.branch,
          profileName: input.profileName,
          profile: input.profile,
          agent: input.agent,
          initialized: input.initialized,
          worktreePath: input.worktreePath,
          creationPrompt: input.creationPrompt,
          followUpPrompt: input.followUpPrompt,
          launchMode: input.launchMode,
          resumeConversationId: input.resumeConversationId,
          model,
          systemPromptPath,
          containerName,
          templates: input.profile.panes,
        }),
        input.initialized.paths.webmuxDir,
      );
      return systemPromptPath;
    }

    const templates = windowPaneTemplates(input.profile.panes, input.agentMode);
    // Chat mode with no other pane in the profile: the window waits for the first `webmux pane add`.
    if (templates.length === 0) return systemPromptPath;
    await ensureSessionLayout(
      this.deps.tmux,
      this.buildSessionLayout({
        templates,
        branch: input.branch,
        profileName: input.profileName,
        profile: input.profile,
        agent: input.agent,
        initialized: input.initialized,
        worktreePath: input.worktreePath,
        creationPrompt: input.creationPrompt,
        followUpPrompt: input.followUpPrompt,
        launchMode: input.launchMode,
        resumeConversationId: input.resumeConversationId,
        model,
        systemPromptPath,
      }),
      input.initialized.paths.webmuxDir,
    );
    return systemPromptPath;
  }

  /** Every launch gets the system prompt, resumes and forks included: most agents
   *  (pi, opencode, custom ones) only see it for the process it is passed to. */
  private async writeLaunchSystemPrompt(input: {
    profile: ProfileConfig;
    initialized: InitializeManagedWorktreeResult;
    agent: AgentDefinition;
  }): Promise<string> {
    const baseSystemPrompt = input.profile.systemPrompt
      ? expandTemplate(input.profile.systemPrompt, input.initialized.runtimeEnv)
      : undefined;
    const systemPromptParts = [baseSystemPrompt, buildWebmuxCliSystemPrompt(input.agent.id)].filter(
      (part): part is string => part !== undefined && part.length > 0,
    );
    return writeSystemPrompt(input.initialized.paths.gitDir, systemPromptParts.join("\n\n"));
  }

  private buildSessionLayout(input: {
    branch: string;
    profileName: string;
    profile: ProfileConfig;
    agent: AgentDefinition;
    initialized: InitializeManagedWorktreeResult;
    worktreePath: string;
    creationPrompt?: string;
    followUpPrompt?: string;
    launchMode: AgentLaunchMode;
    resumeConversationId?: string;
    model?: string;
    systemPromptPath?: string;
    containerName?: string;
    templates: PaneTemplate[];
  }) {
    // Pick the prompt source for the launch mode. Any value supplied for the
    // wrong field is silently ignored — this is the defense PR #116 added.
    const prompt = input.launchMode === "resume" ? input.followUpPrompt : input.creationPrompt;
    const containerName = input.containerName;

    return planSessionLayout(this.deps.projectRoot, input.branch, input.initialized.meta.worktreeId, input.templates, {
      repoRoot: this.deps.projectRoot,
      worktreePath: input.worktreePath,
      paneCommands: containerName
        ? {
            agent: buildDockerAgentPaneCommand({
              agent: input.agent,
              runtimeEnvPath: input.initialized.paths.runtimeEnvPath,
              repoRoot: this.deps.projectRoot,
              worktreePath: input.worktreePath,
              branch: input.branch,
              profileName: input.profileName,
              yolo: input.profile.yolo === true,
              model: input.model,
              systemPromptPath: input.systemPromptPath,
              prompt,
              launchMode: input.launchMode,
              resumeConversationId: input.resumeConversationId,
            }),
            shell: buildDockerShellCommand(
              containerName,
              input.worktreePath,
              input.initialized.paths.runtimeEnvPath,
              hostSandboxUser(),
            ),
          }
        : {
            agent: buildAgentPaneCommand({
              agent: input.agent,
              runtimeEnvPath: input.initialized.paths.runtimeEnvPath,
              repoRoot: this.deps.projectRoot,
              worktreePath: input.worktreePath,
              branch: input.branch,
              profileName: input.profileName,
              yolo: input.profile.yolo === true,
              model: input.model,
              systemPromptPath: input.systemPromptPath,
              prompt,
              launchMode: input.launchMode,
              resumeConversationId: input.resumeConversationId,
            }),
            shell: buildManagedShellCommand(input.initialized.paths.runtimeEnvPath),
          },
    });
  }

  private async cleanupFailedCreate(
    worktreeId: string,
    branch: string,
    worktreePath: string,
    runtime: RuntimeKind,
    deleteBranch: boolean,
  ): Promise<string | null> {
    const cleanupErrors: string[] = [];

    if (runtime === "docker") {
      try {
        await this.deps.docker.removeContainer(branch);
      } catch (error) {
        cleanupErrors.push(`container cleanup failed: ${toErrorMessage(error)}`);
      }
    }

    try {
      await this.killWorktreeWindows(worktreeId, branch);
    } catch (error) {
      cleanupErrors.push(`tmux cleanup failed: ${toErrorMessage(error)}`);
    }

    try {
      await removeManagedWorktree(
        {
          repoRoot: this.deps.projectRoot,
          worktreePath,
          branch,
          force: true,
          deleteBranch,
          deleteBranchForce: deleteBranch,
        },
        this.deps.git,
      );
    } catch (error) {
      cleanupErrors.push(`worktree cleanup failed: ${toErrorMessage(error)}`);
    }
    this.deps.portRegistrations.releaseWorktree(resolve(this.deps.projectRoot), worktreeId);

    return cleanupErrors.length > 0 ? cleanupErrors.join("; ") : null;
  }

  /** Same URL for host and docker runtimes: containers share the host network,
   *  so a loopback base URL reaches the server from inside them too. */
  private controlUrl(): string {
    return `${trimTrailingSlashes(this.deps.controlBaseUrl)}${projectApiPaths.postRuntimeEvent}`;
  }

  /** Control URL + token, always set together (initializeManagedWorktree
   *  rejects one without the other). */
  private async controlEnvFields(): Promise<{ controlUrl: string; controlToken: string }> {
    return { controlUrl: this.controlUrl(), controlToken: await this.deps.getControlToken() };
  }

  /** "unpushed" only counts commits that removal would lose: on no remote branch and
   *  not in the base or main branch. A merged PR (e.g. squash-merged, remote branch
   *  deleted) vouches for the branch. */
  private async findRemovalBlocker(resolved: ResolvedLifecycleWorktree): Promise<RemovalBlocker | null> {
    const status = await this.deps.git.readWorktreeStatus(resolved.entry.path);
    if (status.dirty) return "dirty";
    if (this.deps.hasMergedPr(resolved.worktreeId)) return null;
    const baseBranches = [...new Set([resolved.meta?.baseBranch, this.deps.config.workspace.mainBranch])].filter(
      (branch): branch is string => Boolean(branch),
    );
    const unsaved = await this.deps.git.countUnsavedCommits(resolved.entry.path, baseBranches);
    return unsaved > 0 ? "unpushed" : null;
  }

  private async removeResolvedWorktree(
    resolved: ResolvedLifecycleWorktree,
    options: { keepBranch?: boolean } = {},
  ): Promise<{ branchDeleted: boolean }> {
    await this.runLifecycleHook({
      name: "preRemove",
      command: this.deps.config.lifecycleHooks.preRemove,
      meta: resolved.meta,
      worktreePath: resolved.entry.path,
    });

    const { branch } = resolved;
    if (resolved.meta?.runtime === "docker") {
      await this.deps.docker.removeContainer(branch);
    }

    await this.agentChat.stop(resolved.worktreeId);
    await this.killWorktreeWindows(resolved.worktreeId, branch);
    const branchDeleted = !options.keepBranch && resolved.entry.branch !== null;
    await removeManagedWorktree(
      {
        repoRoot: this.deps.projectRoot,
        worktreePath: resolved.entry.path,
        branch: resolved.entry.branch ?? undefined,
        force: true,
        deleteBranch: branchDeleted,
        deleteBranchForce: branchDeleted,
      },
      this.deps.git,
    );
    await this.updateWorktreeArchivedState(resolved.entry.path, false);
    this.deps.portRegistrations.releaseWorktree(resolve(this.deps.projectRoot), resolved.worktreeId);

    await this.deps.reconciliation.reconcile(this.deps.projectRoot, { force: true });
    return { branchDeleted };
  }

  private async runLifecycleHook(input: {
    name: RunLifecycleHookInput["name"];
    command: string | undefined;
    meta: WorktreeMeta | null;
    worktreePath: string;
  }): Promise<void> {
    if (input.command && !input.meta) {
      log.warn(`[hook] ${input.name} configured but SKIPPED: worktree meta missing cwd=${input.worktreePath}`);
    }
    if (!input.command || !input.meta) return;

    const dotenvValues = await loadDotenvLocal(input.worktreePath);
    await this.deps.hooks.run({
      name: input.name,
      command: input.command,
      cwd: input.worktreePath,
      env: buildRuntimeEnvMap(
        input.meta,
        {
          WEBMUX_WORKTREE_PATH: input.worktreePath,
        },
        dotenvValues,
      ),
    });
  }

  private async reportCreateProgress(progress: CreateWorktreeProgress): Promise<void> {
    await this.deps.onCreateProgress?.(progress);
  }

  private async finishCreateProgress(worktreeId: string): Promise<void> {
    await this.deps.onCreateFinished?.(worktreeId);
  }

  /** Reports `naming_branch` for each target while auto-naming runs, adding
   *  its id to `reported` first so the caller's `finishReported` clears it
   *  on any failure before `createResolvedWorktree` has taken the id over. */
  private async reportNamingBranch(
    reported: Set<string>,
    targets: Array<{ worktreeId: string; agent: AgentId }>,
    input: CreateLifecycleWorktreeInput,
  ): Promise<void> {
    for (const target of targets) {
      reported.add(target.worktreeId);
      await this.reportCreateProgress({
        worktreeId: target.worktreeId,
        profile: input.profile ?? getDefaultProfileName(this.deps.config),
        agent: target.agent,
        phase: "naming_branch",
      });
    }
  }

  private async finishReported(reported: Set<string>): Promise<void> {
    for (const worktreeId of reported) {
      await this.finishCreateProgress(worktreeId);
    }
  }

  private createProgressBase(
    input: ResolvedCreateLifecycleWorktreeInput,
  ): Omit<ResolvedWorktreeCreationProgress, "phase"> {
    const baseBranch =
      input.mode === "new" ? input.baseBranch?.trim() || this.deps.config.workspace.mainBranch : undefined;
    return {
      worktreeId: input.worktreeId,
      branch: input.branch,
      ...(baseBranch ? { baseBranch } : {}),
      path: this.resolveWorktreePath(input.branch),
      profile: input.profile ?? getDefaultProfileName(this.deps.config),
      agent: input.agent,
    };
  }

  private async rollbackCreatedWorktrees(
    created: Array<{ branch: string; worktreeId: string }>,
  ): Promise<string | null> {
    const cleanupErrors: string[] = [];

    for (const { branch, worktreeId } of [...created].reverse()) {
      try {
        await this.removeWorktree(worktreeId, { force: true });
      } catch (error) {
        cleanupErrors.push(`rollback failed for ${branch}: ${toErrorMessage(error)}`);
      }
    }

    return cleanupErrors.length > 0 ? cleanupErrors.join("; ") : null;
  }

  private async createResolvedWorktree(input: ResolvedCreateLifecycleWorktreeInput): Promise<{
    branch: string;
    worktreeId: string;
  }> {
    const requestedBaseBranch = input.baseBranch?.trim();
    if (requestedBaseBranch && !isValidBranchName(requestedBaseBranch)) {
      throw new LifecycleError("Invalid base branch name", 400);
    }
    if (requestedBaseBranch && input.mode === "existing") {
      throw new LifecycleError("Base branch is only supported for new worktrees", 400);
    }
    if (requestedBaseBranch && requestedBaseBranch === input.branch) {
      throw new LifecycleError("Base branch must differ from branch name", 400);
    }

    const branchAvailability = await this.resolveBranchAvailability(input.branch, input.mode);
    const { profileName, profile } = this.resolveProfile(input.profile);
    const agent = this.resolveAgentDefinition(input.agent);
    const createProgressBase = this.createProgressBase(input);
    const { baseBranch, path: worktreePath } = createProgressBase;
    const resolvedMode = resolveCreateAgentMode({
      requested: input.agentMode,
      profileDefault: profile.defaultAgentMode,
      globalDefault: this.deps.globalSettings.get().defaultAgentMode,
      canChat: this.agentChat.canChat(agent, profile),
      agentPane: profile.panes.some((pane) => pane.kind === "agent"),
    });
    if (!resolvedMode.ok) throw new LifecycleError(resolvedMode.error, 400);
    const chatBlocker = resolvedMode.mode === "chat" ? await this.agentChat.chatBlocker(agent) : null;
    if (chatBlocker && input.agentMode === "chat") throw new LifecycleError(chatBlocker, 409);
    if (chatBlocker) log.warn(`[worktree:mode] branch=${input.branch} starts in terminal mode: ${chatBlocker}`);
    const agentMode = chatBlocker ? "terminal" : resolvedMode.mode;
    const deleteBranchOnRollback = input.mode === "new" || branchAvailability.deleteBranchOnRollback;
    let initialized: InitializeManagedWorktreeResult | null = null;

    try {
      await this.reportCreateProgress({
        ...createProgressBase,
        phase: "creating_worktree",
      });

      await mkdir(dirname(worktreePath), { recursive: true });

      initialized = await createManagedWorktree(
        {
          repoRoot: this.deps.projectRoot,
          worktreePath,
          branch: input.branch,
          mode: input.mode,
          ...(baseBranch ? { baseBranch } : {}),
          ...(branchAvailability.startPoint ? { startPoint: branchAvailability.startPoint } : {}),
          profile: profileName,
          agent: agent.id,
          runtime: profile.runtime,
          startupEnvValues: await this.buildStartupEnvValues(input.envOverrides),
          runtimeEnvExtras: { WEBMUX_WORKTREE_PATH: worktreePath },
          ...(await this.controlEnvFields()),
          deleteBranchOnRollback,
          worktreeId: input.worktreeId,
          agentMode,
          ...(input.jiraIssue ? { jiraIssue: input.jiraIssue } : {}),
        },
        {
          git: this.deps.git,
        },
      );

      // Read back by every launch, in either mode.
      if (input.model) {
        await fileConfigChoices.write(initialized.paths.gitDir, [{ configId: MODEL_CONFIG_ID, value: input.model }]);
      }

      await this.reportCreateProgress({
        ...createProgressBase,
        phase: "running_post_create_hook",
      });
      await this.runLifecycleHook({
        name: "postCreate",
        command: this.deps.config.lifecycleHooks.postCreate,
        meta: initialized.meta,
        worktreePath,
      });

      initialized = await this.refreshManagedArtifactsFromMeta({
        gitDir: initialized.paths.gitDir,
        meta: initialized.meta,
        worktreePath,
      });
      await this.reportCreateProgress({
        ...createProgressBase,
        phase: "preparing_runtime",
      });
      await ensureAgentRuntimeArtifacts({
        gitDir: initialized.paths.gitDir,
        worktreePath,
      });
      await this.reportCreateProgress({
        ...createProgressBase,
        phase: "starting_session",
      });
      await this.materializeRuntimeSession({
        branch: input.branch,
        profileName,
        profile,
        agent,
        initialized,
        worktreePath,
        creationPrompt: input.prompt,
        launchMode: "fresh",
        agentMode,
      });

      await this.reportCreateProgress({
        ...createProgressBase,
        phase: "reconciling",
      });
      await this.deps.reconciliation.reconcile(this.deps.projectRoot, { force: true });
      // No TUI takes the prompt in chat mode: it is the session's first turn.
      if (agentMode === "chat" && input.prompt) this.agentChat.startTurn(input.worktreeId, input.prompt);

      return {
        branch: input.branch,
        worktreeId: initialized.meta.worktreeId,
      };
    } catch (error) {
      if (initialized) {
        const cleanupError = await this.cleanupFailedCreate(
          initialized.meta.worktreeId,
          input.branch,
          worktreePath,
          profile.runtime,
          deleteBranchOnRollback,
        );
        if (cleanupError) {
          throw this.wrapOperationError(new Error(`${toErrorMessage(error)}; ${cleanupError}`));
        }
      }
      throw this.wrapOperationError(error);
    } finally {
      await this.finishCreateProgress(input.worktreeId);
    }
  }

  private wrapOperationError(error: unknown): LifecycleError {
    if (error instanceof LifecycleError) {
      return error;
    }

    return new LifecycleError(toErrorMessage(error), 422);
  }
}
