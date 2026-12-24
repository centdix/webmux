import type { AgentMode, LinkedJiraIssue } from "@webmux/api-contract";
import type { AgentId, RuntimeKind } from "./config";

export const WORKTREE_META_SCHEMA_VERSION = 1;
export const WORKTREE_ARCHIVE_STATE_VERSION = 1;
export const OPEN_SESSIONS_STATE_VERSION = 1;

export type WorktreeConversationProvider = "codexAppServer" | "claudeCode" | "opencode" | "pi";

interface WorktreeConversationMetaBase {
  provider: WorktreeConversationProvider;
  conversationId: string;
  cwd: string;
  lastSeenAt: string;
}

export interface CodexWorktreeConversationMeta extends WorktreeConversationMetaBase {
  provider: "codexAppServer";
  threadId: string;
}

export interface ClaudeWorktreeConversationMeta extends WorktreeConversationMetaBase {
  provider: "claudeCode";
  sessionId: string;
}

/** The session of an agent that only chats over ACP: opencode and pi. */
export interface AgentSessionWorktreeConversationMeta extends WorktreeConversationMetaBase {
  provider: "opencode" | "pi";
  sessionId: string;
}

export type WorktreeConversationMeta =
  CodexWorktreeConversationMeta | ClaudeWorktreeConversationMeta | AgentSessionWorktreeConversationMeta;

export type WorktreeTabKind = "root" | "fork";

/** A claude/codex session shown as a tab above the agent terminal pane. The
 *  root tab is the original session; forks are `--fork-session` children of it.
 *  `paneId` is the live tmux pane id (`%N`) and is ephemeral — it is recaptured
 *  whenever the session is rematerialized. `sessionId`/`tabId`/`seq` are durable. */
export interface WorktreeTab {
  tabId: string;
  kind: WorktreeTabKind;
  label: string;
  seq: number | null;
  sessionId: string | null;
  paneId?: string;
  createdAt: string;
}

export interface WorktreeMeta {
  schemaVersion: number;
  worktreeId: string;
  branch: string;
  label?: string;
  baseBranch?: string;
  createdAt: string;
  profile: string;
  agent: AgentId;
  runtime: RuntimeKind;
  startupEnvValues: Record<string, string>;
  conversation?: WorktreeConversationMeta | null;
  agentTerminalStale?: boolean;
  /** Agent-pane tabs. `tabs[0]` is always the root. Absent on worktrees created
   *  before tabs existed — `normalizeWorktreeMeta` backfills a single root tab. */
  tabs?: WorktreeTab[];
  activeTabId?: string;
  /** Monotonic fork numbering, never reused: deleting Fork 2 still yields Fork 4 next. */
  forkCounter?: number;
  /** How the root agent runs. Absent on worktrees created before modes existed, which run their TUI: terminal. */
  agentMode?: AgentMode;
  /** The Jira ticket the worktree was created from, if any. */
  jiraIssue?: JiraIssueLink;
}

export const ROOT_TAB_ID = "root";

/** The session id a tab should treat as the active conversation, regardless of
 *  agent (claude stores `sessionId`, codex stores `threadId`). */
export function conversationSessionId(conversation: WorktreeConversationMeta | null | undefined): string | null {
  if (!conversation) return null;
  return conversation.provider === "codexAppServer" ? conversation.threadId : conversation.sessionId;
}

export interface ArchivedWorktreeEntry {
  path: string;
  archivedAt: string;
}

export interface WorktreeArchiveState {
  schemaVersion: number;
  entries: ArchivedWorktreeEntry[];
}

/** A periodically-saved snapshot of which worktree sessions were open, so they
 *  are re-opened when the project next starts (e.g. after a server restart or reboot). */
export interface OpenSessionsState {
  schemaVersion: number;
  savedAt: string;
  branches: string[];
}

/** A chat setting the user chose (model, mode, …), as the adapter's config option and its value. */
export interface AcpConfigChoice {
  configId: string;
  value: string | boolean;
}

/** The id every adapter gives its model option. */
export const MODEL_CONFIG_ID = "model";

export function chosenModel(choices: readonly AcpConfigChoice[]): string | undefined {
  const value = choices.find((choice) => choice.configId === MODEL_CONFIG_ID)?.value;
  return typeof value === "string" ? value : undefined;
}

export interface WorktreeStoragePaths {
  gitDir: string;
  webmuxDir: string;
  metaPath: string;
  runtimeEnvPath: string;
  controlEnvPath: string;
  prsPath: string;
  artifactsPath: string;
  systemPromptPath: string;
  /** The chat's system prompt, kept apart from the TUI's expanded one. */
  acpSystemPromptPath: string;
  /** The ACP chat turn in flight, if any (see `AcpTurnMarker`). */
  acpTurnPath: string;
  /** The chat settings the user chose (see `AcpConfigChoice`). */
  acpConfigPath: string;
}

export interface ControlEnvMap extends Record<string, string> {
  WEBMUX_CONTROL_URL: string;
  WEBMUX_CONTROL_TOKEN: string;
  WEBMUX_WORKTREE_ID: string;
  WEBMUX_BRANCH: string;
}

export type AgentLifecycle = "closed" | "starting" | "running" | "idle" | "stopped" | "error";

export interface GitWorktreeRuntimeState {
  exists: boolean;
  branch: string;
  dirty: boolean;
  aheadCount: number;
  currentCommit: string | null;
}

export interface SessionRuntimeState {
  exists: boolean;
  sessionName: string | null;
  windowName: string;
  paneCount: number;
}

export interface AgentRuntimeState {
  runtime: RuntimeKind;
  lifecycle: AgentLifecycle;
  lastStartedAt: string | null;
  lastEventAt: string | null;
  lastError: string | null;
}

export interface ServiceRuntimeState {
  name: string;
  port: number | null;
  running: boolean;
  url: string | null;
}

export interface PrComment {
  type: "comment" | "inline";
  author: string;
  body: string;
  createdAt: string;
  path?: string;
  line?: number | null;
  diffHunk?: string;
  isReply?: boolean;
}

export interface CiCheck {
  name: string;
  status: "pending" | "success" | "failed" | "skipped";
  url: string | null;
  /** The GitHub Actions job behind the check; null for external checks. */
  jobId: number | null;
}

export interface PrEntry {
  /** "" for the project's own repo, a linked repo's alias, else `owner/name`. */
  repo: string;
  number: number;
  /** Head branch; absent until the first sync reads it. */
  branch?: string;
  state: "open" | "closed" | "merged";
  isDraft: boolean;
  reviewDecision: "none" | "approved" | "changes_requested" | "review_required";
  url: string;
  updatedAt: string;
  ciStatus: "none" | "pending" | "success" | "failed";
  ciChecks: CiCheck[];
  comments: PrComment[];
  /** The gh stack this PR belongs to, when it has at least one other layer. */
  stack?: PrStack;
}

/** One branch of a gh stack and its PR. */
export interface PrStackLayer {
  branch: string;
  number: number;
  url: string;
  state: PrEntry["state"];
  isDraft: boolean;
  reviewDecision: PrEntry["reviewDecision"];
  ciStatus: PrEntry["ciStatus"];
}

export interface PrStack {
  /** gh-stack's stack number. */
  number: number;
  /** Bottom (next to trunk) to top. */
  layers: PrStackLayer[];
}

export interface LinearIssueState {
  name: string;
  color: string;
  type: string;
}

export interface LinkedLinearIssue {
  identifier: string;
  url: string;
  state: LinearIssueState;
}

/** What is saved of a Jira ticket. Its status is not: it would go stale. */
export type JiraIssueLink = Pick<LinkedJiraIssue, "key" | "url">;

export type WorktreeCreationPhase =
  | "naming_branch"
  | "creating_worktree"
  | "preparing_runtime"
  | "running_post_create_hook"
  | "starting_session"
  | "reconciling";

/** The phases a creation goes through once its branch is known. */
export type ResolvedWorktreeCreationPhase = Exclude<WorktreeCreationPhase, "naming_branch">;

export interface CreatingWorktreeState {
  worktreeId: string;
  branch: string;
  baseBranch?: string;
  path: string;
  profile: string | null;
  agentName: AgentId | null;
  phase: ResolvedWorktreeCreationPhase;
}

/** A creation whose branch is still being named: it has no branch or path yet. */
export interface PendingWorktreeCreationState {
  worktreeId: string;
  profile: string;
  agentName: AgentId;
  phase: "naming_branch";
}

export interface PendingCreationSnapshot {
  id: string;
  profile: string;
  agentName: AgentId;
  agentLabel: string | null;
  phase: "naming_branch";
}

export interface WorktreeCreationSnapshot {
  phase: WorktreeCreationPhase;
}

export interface ManagedWorktreeRuntimeState {
  worktreeId: string;
  managed: boolean;
  branch: string;
  label: string | null;
  baseBranch: string | null;
  path: string;
  profile: string | null;
  agentName: AgentId | null;
  agentTerminalStale: boolean;
  tabs: WorktreeTab[];
  activeTabId: string | null;
  /** The mode stored in the worktree's meta; the effective one also needs the agent to chat (`effectiveAgentMode`). */
  agentMode: AgentMode;
  /** The Jira ticket the worktree was created from. */
  jiraIssue: JiraIssueLink | null;
  git: GitWorktreeRuntimeState;
  session: SessionRuntimeState;
  agent: AgentRuntimeState;
  services: ServiceRuntimeState[];
  prs: PrEntry[];
}

export interface NotificationView {
  id: number;
  branch: string;
  type: "agent_stopped" | "pr_opened" | "runtime_error" | "worktree_auto_removed" | "artifact_added";
  message: string;
  url?: string;
  timestamp: number;
}

export interface WorktreeSnapshot {
  id: string;
  managed: boolean;
  branch: string;
  label: string | null;
  baseBranch?: string;
  path: string;
  dir: string;
  archived: boolean;
  profile: string | null;
  agentName: AgentId | null;
  agentLabel: string | null;
  agentTerminalStale: boolean;
  mux: boolean;
  dirty: boolean;
  unpushed: boolean;
  paneCount: number;
  status: string;
  elapsed: string;
  services: ServiceRuntimeState[];
  prs: PrEntry[];
  linearIssue: LinkedLinearIssue | null;
  jiraIssue: LinkedJiraIssue | null;
  creation: WorktreeCreationSnapshot | null;
  tabs: WorktreeTab[];
  activeTabId: string | null;
  /** null when the worktree cannot chat over ACP at all. */
  agentMode: AgentMode | null;
  agentWaiting: boolean;
}

export interface ProjectSnapshot {
  project: {
    name: string;
    mainBranch: string;
  };
  worktrees: WorktreeSnapshot[];
  /** Creations still naming their branch, not yet worktrees. */
  pendingCreations: PendingCreationSnapshot[];
  notifications: NotificationView[];
}

export interface WorktreeListResponse {
  worktrees: WorktreeSnapshot[];
}

export interface NativeTerminalLaunch {
  worktreeId: string;
  branch: string;
  path: string;
  shellCommand: string;
}
