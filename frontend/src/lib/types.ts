import type {
  AgentId,
  AgentMode,
  AppNotification,
  IdeKind,
  LinearIssueLabel,
  LinkedJiraIssue,
  LinkedLinearIssue,
  PendingWorktreeCreation,
  PrEntry,
  ServiceStatus,
  WorktreeCreationPhase,
  WorktreeArtifact,
  WorktreeTab,
} from "@webmux/api-contract";

export type {
  AddProjectResponse,
  AgentChatCommand,
  AgentChatConfigOption,
  AgentChatElicitationAnswerRequest,
  AgentChatElicitationContent,
  AgentChatElicitationField,
  AgentChatElicitationValue,
  AgentChatEvent,
  AgentChatHistoryResponse,
  AgentChatItem,
  AgentChatPastSession,
  AgentChatPermissionOption,
  AgentChatQueuedMessage,
  AgentChatSendMode,
  AgentChatSendResponse,
  AgentChatSession,
  AgentChatSessionListResponse,
  AgentChatSnapshot,
  AgentChatToolContent,
  AgentChatToolKind,
  AgentChatUsage,
  AgentMode,
  GlobalSettings,
  SetWorktreeAgentModeRequest,
  SetWorktreeAgentModeResponse,
  AgentCapabilities,
  AgentDetails,
  AgentId,
  AgentKind,
  BuiltInAgentId,
  AgentListResponse,
  AgentResponse,
  AgentSummary,
  ValidateCustomAgentResponse,
  AppConfig,
  AppNotification,
  AvailableBranch,
  AvailableBranchesQuery,
  BranchListResponse,
  BrowserStatus,
  CiCheck,
  CreateWorktreeRequest,
  CreateWorktreeResponse,
  TmuxTarget,
  JiraIssue,
  JiraIssueAvailability,
  JiraIssueStatus,
  JiraIssuesResponse,
  LinearIssue,
  LinearIssueAvailability,
  LinearIssueLabel,
  LinearIssueState,
  LinearIssuesResponse,
  LinkedJiraIssue,
  LinkedLinearIssue,
  LinkedRepoInfo,
  NotificationDismissal,
  FromJiraInput,
  FromLinearInput,
  IdeKind,
  PrComment,
  PrEntry,
  PrStack,
  ProfileConfig,
  ProjectSnapshot,
  ProjectSummary,
  ProjectWorktreeSnapshot,
  PullMainResult,
  UpsertCustomAgentRequest,
  ServiceStatus,
  SendWorktreePromptRequest,
  SendWorktreePromptResponse,
  SetWorktreeArchivedRequest,
  SetWorktreeArchivedResponse,
  SetWorktreeLabelRequest,
  SetWorktreeLabelResponse,
  WorktreeCreationPhase,
  WorktreeCreationState,
  WorktreeCreateMode,
  WorktreeDiffResponse,
  WorktreeListResponse,
  WorktreeTab,
  ArtifactKind,
  WorktreeArtifact,
} from "@webmux/api-contract";

export interface FileUploadResult {
  files: Array<{ path: string }>;
}

export interface AskUserQuestionOption {
  label: string;
  description?: string;
}

export interface AskUserQuestionItem {
  question: string;
  header: string;
  multiSelect?: boolean;
  options: AskUserQuestionOption[];
}

export interface AskUserQuestionInput {
  questions: AskUserQuestionItem[];
}

export interface DiffViewerProps {
  project: string;
  worktreeId: string;
  branch: string;
  ideUrl?: string | null;
  onclose: () => void;
}

export interface ArtifactContent {
  content: string | Blob;
  mtimeMs: number;
}

/** Lines of a source file, 1-based and inclusive. */
export interface LineRange {
  start: number;
  end: number;
}

/** One top-level block of rendered Markdown and the source lines it came from. */
export interface MarkdownBlock {
  html: string;
  lines: LineRange;
  /** For a block that is one list: the lines of each top-level item, in order. */
  itemLines: LineRange[];
}

/** Where a review comment points in a rendered Markdown document: text only, so it can be found
 *  again after the document changes. */
export interface MarkdownAnchor {
  /** The rendered text the reviewer selected, blocks separated by `\n`. */
  quote: string;
  /** Rendered text just before the quote: as much as it takes to tell the quote apart. */
  prefix: string;
  /** Rendered text just after the quote. */
  suffix: string;
  /** The nearest heading above the quote, if any. */
  heading: string | null;
}

export interface MarkdownComment {
  id: string;
  anchor: MarkdownAnchor;
  text: string;
  /** The passage changed and the reviewer chose to send the original quote anyway. */
  sendOriginal: boolean;
}

/** A reviewer's pending comments on one Markdown artifact, sent to the agent in one message. */
export interface MarkdownReview {
  comments: MarkdownComment[];
  /** Replaces the default "revise the document" request when not blank. */
  instruction: string;
}

/** The comment being written: a new one when `id` is null. */
export interface ReviewDraft {
  id: string | null;
  anchor: MarkdownAnchor;
  text: string;
  /** Saving also points an existing comment at `anchor`. */
  reattach: boolean;
}

/** A review comment as listed and numbered: in document order, those whose passage changed last. */
export interface MarkdownReviewEntry {
  comment: MarkdownComment;
  number: number;
  /** The passage can no longer be found in the document. */
  changed: boolean;
}

export interface ArtifactViewerProps {
  project: string;
  worktreeId: string;
  artifact: WorktreeArtifact;
  sshHost: string;
  ide: IdeKind;
  onclose: () => void;
}

/** What the panel right of the terminal or chat shows, and for which worktree. */
export type SidePanel = { worktree: WorktreeRef } & (
  | { view: "diff" }
  | { view: "artifact"; artifact: WorktreeArtifact }
  /** `pr` as it was on opening: the panel shows its current state while the worktree still lists it. */
  | { view: "ci"; pr: PrEntry }
);

/** A Linear issue or Jira ticket as the panels and dialogs show it. Both trackers can have an `ENG-123`: only
 *  `provider` tells them apart. */
export interface TrackerIssue {
  provider: "linear" | "jira";
  key: string;
  url: string;
  title: string;
  /** Markdown for Jira. */
  description: string | null;
  /** Suggested branch for a new worktree. */
  branchName: string;
  status: { name: string; /** A CSS color. */ color: string };
  priority: string | null;
  /** The Linear team, then its project if any. */
  scope: string[];
  labels: LinearIssueLabel[];
  dueDate: string | null;
}

/** Identity of a worktree across projects: its runtime id, which stays the
 *  same when its branch is renamed or checked out. */
export interface WorktreeRef {
  project: string;
  id: string;
}

export interface WorktreeInfo extends WorktreeRef {
  managed: boolean;
  branch: string;
  label: string | null;
  baseBranch?: string;
  archived: boolean;
  agent: string;
  mux: string;
  path: string;
  dir: string | null;
  dirty: boolean;
  unpushed: boolean;
  status: string;
  elapsed: string;
  profile: string | null;
  agentName: AgentId | null;
  agentLabel: string | null;
  agentTerminalStale: boolean;
  /** null when the worktree cannot chat over ACP (flag off, Docker, agent without ACP). */
  agentMode: AgentMode | null;
  /** In chat mode, the agent waits for an approval or an answer. */
  agentWaiting: boolean;
  services: ServiceStatus[];
  paneCount: number;
  prs: PrEntry[];
  linearIssue: LinkedLinearIssue | null;
  jiraIssue: LinkedJiraIssue | null;
  creating: boolean;
  creationPhase: WorktreeCreationPhase | null;
  tabs: WorktreeTab[];
  activeTabId: string | null;
}

/** A creation still naming its branch: it has no worktree yet, only the id
 *  its worktree will get. */
export interface PendingCreationInfo extends PendingWorktreeCreation {
  project: string;
}

/** A worktree named before its project's list has loaded: by the URL hash
 *  (a branch) or by the saved selection (an id). */
export type PendingSelection = { project: string; branch: string } | { project: string; id: string };

/** One project's worktrees from the hub listing; `error` is that project's fetch failure. */
export interface ProjectWorktreeList {
  prefix: string;
  name: string;
  worktrees: WorktreeInfo[];
  pendingCreations: PendingCreationInfo[];
  error: string | null;
}

export interface WorktreeListRow {
  kind: "worktree";
  worktree: WorktreeInfo;
  depth: number;
}

/** A sidebar row for a creation still naming its branch. */
export interface PendingListRow {
  kind: "pending";
  pending: PendingCreationInfo;
  depth: 0;
}

export type ActiveListRow = WorktreeListRow | PendingListRow;

/** A project's rows in the sidebar: active ones, then the archived ones
 *  folded at the bottom. Both pass the search, favorites first, sub-worktrees
 *  nested; creations still naming their branch sit at the top of the active
 *  rows, after the favorites. */
export interface ProjectListRows {
  active: ActiveListRow[];
  /** Worktrees created outside webmux, archived ones left out. */
  unmanaged: WorktreeListRow[];
  archived: WorktreeListRow[];
}

/** What a project's header in the sidebar shows. */
export interface ProjectHeader {
  prefix: string;
  name: string;
  initials: string;
  /** Tailwind classes tinting the avatar. */
  tint: string;
  /** Active worktrees waiting, in error or finished unread. */
  needsYou: number;
  /** An agent works or a worktree is being created. */
  running: boolean;
  error: string | null;
}

/** A project in the sidebar: its header and its rows passing the search. */
export interface ProjectSection extends ProjectHeader {
  rows: ProjectListRows;
  /** Its rows show under the header; a search opens every project. */
  open: boolean;
  /** The group of worktrees created outside webmux is unfolded. */
  showUnmanaged: boolean;
  /** The archived group is unfolded. */
  showArchived: boolean;
}

/** Sidebar items moved by hand, each with the siblings it was dropped below.
 *  Those not in it keep their automatic place. */
export type ManualOrder = ReadonlyMap<string, readonly string[]>;

/** An item the sidebar reorders, with the rows that move along: itself first,
 *  then its sub-worktrees. */
export interface ReorderBlock {
  key: string;
  rowKeys: string[];
}

/** The side of a row where a dragged item would land. */
export interface DropLine {
  rowKey: string;
  edge: "top" | "bottom";
}

/** A repo a project header pulls or opens in the IDE: the project's own
 *  (`repo: null`) or one of its linked repos (`repo` = alias). */
export interface ProjectRepo {
  repo: string | null;
  label: string;
  ideUrl: string | null;
}

export type ToastTone = "info" | "success" | "waiting" | "error";

export interface ToastInput {
  tone: ToastTone;
  message: string;
  detail?: string;
}

export interface UiToastItem extends ToastInput {
  id: string;
  source: "ui";
}

export interface NotificationToastItem extends ToastInput {
  id: string;
  source: "notification";
  notification: AppNotification;
  branch: string;
  url?: string;
}

export type ToastItem = UiToastItem | NotificationToastItem;

/** Boot-time project resolution: a project to open, none registered, or the
 *  project list could not be fetched (distinct from an empty list). */
export type InitialProject =
  { kind: "project"; prefix: string } | { kind: "none" } | { kind: "error"; message: string };
