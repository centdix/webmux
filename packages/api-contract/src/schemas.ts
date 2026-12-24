import { z } from "zod";
import { AgentChatSendModeSchema, AgentModeSchema } from "./agent-mode";

const BooleanLikeSchema = z.union([
  z.boolean(),
  z.literal("true").transform(() => true),
  z.literal("false").transform(() => false),
]);

export const ErrorResponseSchema = z.object({
  error: z.string(),
});

export const OkResponseSchema = z.object({
  ok: z.literal(true),
});

export const EnabledResponseSchema = z.object({
  ok: z.literal(true),
  enabled: z.boolean(),
});

export const BuiltInAgentIdSchema = z.enum(["claude", "codex", "opencode", "pi"]);
export const AgentIdSchema = z.string().trim().min(1);
export const AgentKindSchema = BuiltInAgentIdSchema;
export const IdeKindSchema = z.enum(["cursor", "vscode"]);
export const WorktreeCreateModeSchema = z.enum(["new", "existing"]);

export const LinearIssueIdSchema = z.string().regex(/^[A-Z]+-\d+$/, "Expected Linear issue id (e.g. ENG-123)");

export const FromLinearInputSchema = z.object({
  issueId: LinearIssueIdSchema,
});

export const JiraIssueKeySchema = z.string().regex(/^[A-Z][A-Z0-9]+-\d+$/, "Expected Jira issue key (e.g. ENG-123)");

export const FromJiraInputSchema = z.object({
  issueKey: JiraIssueKeySchema,
});

export const AgentCapabilitiesSchema = z.object({
  terminal: z.literal(true),
  inAppChat: z.boolean(),
  conversationHistory: z.boolean(),
  interrupt: z.boolean(),
  resume: z.boolean(),
});

export const AgentSummarySchema = z.object({
  id: AgentIdSchema,
  label: z.string(),
  kind: z.enum(["builtin", "custom"]),
  capabilities: AgentCapabilitiesSchema,
});

export const AgentDetailsSchema = z.object({
  id: AgentIdSchema,
  label: z.string(),
  kind: z.enum(["builtin", "custom"]),
  capabilities: AgentCapabilitiesSchema,
  startCommand: z.string().nullable(),
  resumeCommand: z.string().nullable(),
  sandboxInstall: z.string().nullable(),
});

export const AgentListResponseSchema = z.object({
  agents: z.array(AgentDetailsSchema),
});

export const UpsertCustomAgentRequestSchema = z.object({
  label: z.string().trim().min(1),
  startCommand: z.string().trim().min(1),
  resumeCommand: z.string().trim().optional(),
  sandboxInstall: z.string().trim().optional(),
});

export const AgentResponseSchema = z.object({
  agent: AgentDetailsSchema,
});

export const ValidateCustomAgentResponseSchema = z.object({
  normalizedId: AgentIdSchema,
  warnings: z.array(z.string()),
});
export const WorktreeCreationPhaseSchema = z.enum([
  "naming_branch",
  "creating_worktree",
  "preparing_runtime",
  "running_post_create_hook",
  "starting_session",
  "reconciling",
]);

export const AvailableBranchSchema = z.object({
  name: z.string(),
});

export const AvailableBranchesQuerySchema = z.object({
  includeRemote: BooleanLikeSchema.optional(),
});

const NumberLikePathParamSchema = z.union([
  z.number().int().nonnegative(),
  z
    .string()
    .regex(/^\d+$/)
    .transform((value) => Number(value)),
]);

export const BranchListResponseSchema = z.object({
  branches: z.array(AvailableBranchSchema),
});

const ModelNameSchema = z.string().trim().min(1);

export const CreateWorktreeRequestSchema = z
  .object({
    mode: WorktreeCreateModeSchema.optional(),
    branch: z.string().optional(),
    baseBranch: z.string().optional(),
    profile: z.string().optional(),
    agent: AgentIdSchema.optional(),
    agents: z.array(AgentIdSchema).min(1).optional(),
    prompt: z.string().optional(),
    envOverrides: z.record(z.string()).optional(),
    fromLinear: FromLinearInputSchema.optional(),
    fromJira: FromJiraInputSchema.optional(),
    /** Id for the primary worktree, chosen by the caller so it can follow the worktree while it is created. */
    worktreeId: z.string().uuid().optional(),
    /** How the agent runs; defaults to the profile's `defaultAgentMode`, else the global setting (terminal unless set). */
    agentMode: AgentModeSchema.optional(),
    /** The model of the one selected agent, named as its CLI's `--model` takes it. Without one, the agent picks. */
    model: ModelNameSchema.optional(),
    /** The same for each of several agents, by agent id. Built-in agents only. */
    models: z.record(AgentIdSchema, ModelNameSchema).optional(),
  })
  .refine((request) => !(request.fromJira && request.fromLinear), {
    path: ["fromJira"],
    message: "Cannot be combined with fromLinear",
  })
  .refine((request) => !(request.model && request.models), {
    path: ["model"],
    message: "Cannot be combined with models",
  });

export const OpenWorktreeRequestSchema = z.object({
  prompt: z.string().optional(),
});

/** Where a worktree's agent window lives in tmux. */
export const TmuxTargetSchema = z.object({
  session: z.string(),
  /** Exact target for `tmux select-window -t`. */
  windowTarget: z.string(),
});

export const OpenWorktreeResponseSchema = z.object({
  ok: z.literal(true),
  tmux: TmuxTargetSchema,
});

export const CreateWorktreeResponseSchema = z.object({
  /** The created worktrees, primary first. */
  worktrees: z.array(z.object({ worktreeId: z.string(), branch: z.string(), tmux: TmuxTargetSchema })).min(1),
});

export const RemoveWorktreeRequestSchema = z.object({
  /** Remove even when the worktree has uncommitted changes or unpushed commits. */
  force: z.boolean().optional(),
  /** Keep the branch after removing the worktree. */
  keepBranch: z.boolean().optional(),
});

export const RemoveWorktreeResponseSchema = z.object({
  ok: z.literal(true),
  branchDeleted: z.boolean(),
});

export const PruneWorktreesRequestSchema = z.object({
  dryRun: z.boolean().optional(),
  /** The branches confirmed from a dry run; only those still closed are removed. */
  branches: z.array(z.string()).optional(),
});

export const PruneWorktreesResponseSchema = z.object({
  /** Closed worktrees removed, or with `dryRun` the ones that would be. */
  branches: z.array(z.string()),
  /** Closed worktrees left alone: busy, dirty, unpushed, or reopened before their removal. */
  skipped: z.array(z.object({ branch: z.string(), reason: z.string() })),
  failed: z.array(z.object({ branch: z.string(), error: z.string() })),
});

export const SetWorktreeArchivedRequestSchema = z.object({
  archived: z.boolean(),
});

export const SetWorktreeArchivedResponseSchema = z.object({
  ok: z.literal(true),
  archived: z.boolean(),
});

export const SetWorktreeLabelRequestSchema = z.object({
  label: z.string().trim().max(80).nullable(),
});

export const SetWorktreeLabelResponseSchema = z.object({
  ok: z.literal(true),
  label: z.string().nullable(),
});

export const SetWorktreeProfileRequestSchema = z.object({
  profile: z.string().trim().min(1),
});

export const SetWorktreeProfileResponseSchema = z.object({
  ok: z.literal(true),
  profile: z.string(),
  /** True when the tmux session was rebuilt with the new profile's panes.
   *  False when the worktree was closed — the new profile applies on next open. */
  restarted: z.boolean(),
});

export const ToggleEnabledRequestSchema = z.object({
  enabled: z.boolean(),
});

export const SendWorktreePromptRequestSchema = z.object({
  text: z.string().min(1),
  preamble: z.string().optional(),
  /** Chat mode, while a turn runs: steer it or queue the prompt (default: steer when the agent can). */
  mode: AgentChatSendModeSchema.optional(),
});

/** `typed`: into the agent's pane (terminal mode). The others: as `AgentChatSendResponse.delivery`. */
export const SendWorktreePromptResponseSchema = z.object({
  ok: z.literal(true),
  delivery: z.enum(["typed", "started", "steered", "queued"]),
});

export const PullMainRequestSchema = z.object({
  force: z.boolean().optional(),
  repo: z.string().optional(),
});

export const PullMainStatusSchema = z.enum(["updated", "already_up_to_date", "fetch_failed", "merge_failed"]);

export const PullMainResponseSchema = z.object({
  status: PullMainStatusSchema,
  from: z.string().optional(),
  to: z.string().optional(),
  error: z.string().optional(),
});

export const ServiceStatusSchema = z.object({
  name: z.string(),
  port: z.number().nullable(),
  running: z.boolean(),
  url: z.string().nullable().optional(),
});

export const PrCommentSchema = z.object({
  type: z.enum(["comment", "inline"]),
  author: z.string(),
  body: z.string(),
  createdAt: z.string(),
  path: z.string().optional(),
  line: z.number().nullable().optional(),
  diffHunk: z.string().optional(),
  isReply: z.boolean().optional(),
});

export const CiCheckSchema = z.object({
  name: z.string(),
  status: z.enum(["pending", "success", "failed", "skipped"]),
  url: z.string().nullable(),
  /** The GitHub Actions job behind the check; null for external checks. */
  jobId: z.number().nullable(),
});

export const PrStackLayerSchema = z.object({
  branch: z.string(),
  number: z.number(),
  url: z.string(),
  state: z.enum(["open", "closed", "merged"]),
  isDraft: z.boolean(),
  reviewDecision: z.enum(["none", "approved", "changes_requested", "review_required"]),
  ciStatus: z.enum(["none", "pending", "success", "failed"]),
});

export const PrStackSchema = z.object({
  number: z.number(),
  layers: z.array(PrStackLayerSchema),
});

export const PrEntrySchema = z.object({
  /** "" for the project's own repo, a linked repo's alias, else `owner/name`. */
  repo: z.string(),
  number: z.number(),
  /** Head branch; absent until the first sync reads it. */
  branch: z.string().optional(),
  state: z.enum(["open", "closed", "merged"]),
  isDraft: z.boolean(),
  reviewDecision: z.enum(["none", "approved", "changes_requested", "review_required"]),
  url: z.string(),
  updatedAt: z.string(),
  ciStatus: z.enum(["none", "pending", "success", "failed"]),
  ciChecks: z.array(CiCheckSchema),
  comments: z.array(PrCommentSchema),
  stack: PrStackSchema.optional(),
});

export const LinearIssueLabelSchema = z.object({
  name: z.string(),
  color: z.string(),
});

export const LinearIssueStateSchema = z.object({
  name: z.string(),
  color: z.string(),
  type: z.string(),
});

export const LinkedLinearIssueSchema = z.object({
  identifier: z.string(),
  url: z.string(),
  state: LinearIssueStateSchema,
});

export const LinearIssueSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  priority: z.number(),
  priorityLabel: z.string(),
  url: z.string(),
  branchName: z.string(),
  dueDate: z.string().nullable(),
  updatedAt: z.string(),
  state: LinearIssueStateSchema,
  team: z.object({
    name: z.string(),
    key: z.string(),
  }),
  labels: z.array(LinearIssueLabelSchema),
  project: z.string().nullable(),
});

export const LinearIssueAvailabilitySchema = z.enum(["disabled", "missing_api_key", "ready"]);

export const LinearIssuesResponseSchema = z.object({
  availability: LinearIssueAvailabilitySchema,
  issues: z.array(LinearIssueSchema),
});

export const JiraIssueStatusSchema = z.object({
  name: z.string(),
  /** The group a status belongs to. Each site names its own statuses, these are the same everywhere. Jira has a fourth
   *  key, `undefined`, for a status without a category: the server reports it as `new`. */
  category: z.enum(["new", "indeterminate", "done"]),
});

export const LinkedJiraIssueSchema = z.object({
  key: z.string(),
  url: z.string(),
  /** null when unknown: only the open tickets assigned to the server's account have a known status. */
  status: JiraIssueStatusSchema.nullable(),
});

export const JiraIssueSchema = LinkedJiraIssueSchema.extend({
  status: JiraIssueStatusSchema,
  title: z.string(),
  projectKey: z.string(),
  priority: z.string().nullable(),
  /** Markdown to render: what was typed in Jira is escaped. */
  description: z.string().nullable(),
  /** Suggested branch for a new worktree. */
  branchName: z.string(),
});

export const JiraIssueAvailabilitySchema = z.enum(["disabled", "missing_cli", "unauthenticated", "ready"]);

export const JiraIssuesResponseSchema = z.object({
  availability: JiraIssueAvailabilitySchema,
  issues: z.array(JiraIssueSchema),
});

export const WorktreeCreationStateSchema = z.object({
  phase: WorktreeCreationPhaseSchema,
});

export const AppNotificationSchema = z.object({
  id: z.number(),
  /** Prefix of the project that emitted it; ids are only unique per project. */
  project: z.string(),
  worktreeId: z.string(),
  branch: z.string(),
  type: z.enum(["agent_stopped", "pr_opened", "runtime_error", "worktree_auto_removed", "artifact_added"]),
  message: z.string(),
  url: z.string().optional(),
  timestamp: z.number(),
});

/** Payload of a `dismiss` event on the hub notification stream. */
export const NotificationDismissalSchema = z.object({
  project: z.string(),
  id: z.number(),
});

export const WorktreeTabSchema = z.object({
  tabId: z.string(),
  kind: z.enum(["root", "fork"]),
  label: z.string(),
  seq: z.number().nullable(),
  sessionId: z.string().nullable(),
  paneId: z.string().optional(),
  createdAt: z.string(),
});

export const ProjectWorktreeSnapshotSchema = z.object({
  /** Runtime worktree id: a UUID for worktrees created by webmux, `u-<hash of path>` for
   *  worktrees created outside webmux (kept when webmux adopts them). */
  id: z.string(),
  /** Whether the worktree has webmux metadata, regardless of its id. */
  managed: z.boolean(),
  branch: z.string(),
  label: z.string().nullable(),
  baseBranch: z.string().optional(),
  path: z.string(),
  dir: z.string(),
  archived: z.boolean(),
  profile: z.string().nullable(),
  agentName: AgentIdSchema.nullable(),
  agentLabel: z.string().nullable(),
  agentTerminalStale: z.boolean(),
  mux: z.boolean(),
  dirty: z.boolean(),
  unpushed: z.boolean(),
  paneCount: z.number(),
  status: z.string(),
  elapsed: z.string(),
  services: z.array(ServiceStatusSchema),
  prs: z.array(PrEntrySchema),
  linearIssue: LinkedLinearIssueSchema.nullable(),
  /** The Jira ticket the worktree was created from, else the assigned one whose key is in the branch name. Older
   *  servers omit it. */
  jiraIssue: LinkedJiraIssueSchema.nullable().optional(),
  creation: WorktreeCreationStateSchema.nullable(),
  /** Agent-pane tabs (`tabs[0]` is the root). Default keeps older servers valid. */
  tabs: z.array(WorktreeTabSchema).default([]),
  activeTabId: z.string().nullable().default(null),
  /** How the agent runs; null when the worktree cannot chat over ACP at all (flag off, docker, an agent
   *  without ACP): it runs its TUI the way it always did. */
  agentMode: AgentModeSchema.nullable().default(null),
  /** In chat mode, the agent waits for an approval or an answer. Default keeps older servers valid. */
  agentWaiting: z.boolean().default(false),
});

/** A worktree creation still naming its branch: no branch or path yet. Its
 *  `id` is the one the worktree will have once created. */
export const PendingWorktreeCreationSchema = z.object({
  id: z.string(),
  profile: z.string(),
  agentName: AgentIdSchema,
  agentLabel: z.string().nullable(),
  phase: z.literal("naming_branch"),
});

export const ProjectSnapshotSchema = z.object({
  project: z.object({
    name: z.string(),
    mainBranch: z.string(),
  }),
  worktrees: z.array(ProjectWorktreeSnapshotSchema),
  /** Default keeps older servers valid. */
  pendingCreations: z.array(PendingWorktreeCreationSchema).default([]),
  notifications: z.array(AppNotificationSchema),
});

export const WorktreeListResponseSchema = z.object({
  worktrees: z.array(ProjectWorktreeSnapshotSchema),
});

export const UnpushedCommitSchema = z.object({
  hash: z.string(),
  message: z.string(),
});

export const WorktreeBranchDiffSchema = z.object({
  /** The branch it is compared with, e.g. `origin/main`. */
  base: z.string(),
  diff: z.string(),
  truncated: z.boolean(),
});

export const WorktreeDiffResponseSchema = z.object({
  /** Everything since the branch left its base, committed or not; null when nothing is committed. */
  branchDiff: WorktreeBranchDiffSchema.nullable(),
  uncommitted: z.string(),
  uncommittedTruncated: z.boolean(),
  gitStatus: z.string(),
  unpushedCommits: z.array(UnpushedCommitSchema),
});

export const ProfileConfigSchema = z.object({
  name: z.string(),
  systemPrompt: z.string().optional(),
});

export const LinkedRepoInfoSchema = z.object({
  alias: z.string(),
  dir: z.string().optional(),
});

export const UpdateDefaultAgentRequestSchema = z.object({ agent: AgentIdSchema.nullable() });
export type UpdateDefaultAgentRequest = z.infer<typeof UpdateDefaultAgentRequestSchema>;

export const AppConfigSchema = z.object({
  name: z.string(),
  profiles: z.array(ProfileConfigSchema),
  agents: z.array(AgentSummarySchema),
  defaultProfileName: z.string(),
  defaultAgentId: AgentIdSchema,
  localDefaultAgentId: AgentIdSchema.nullable(),
  autoName: z.boolean(),
  startupEnvs: z.record(z.union([z.string(), z.boolean()])),
  linkedRepos: z.array(LinkedRepoInfoSchema),
  linearAutoCreateWorktrees: z.boolean(),
  autoRemoveOnMerge: z.boolean(),
  projectDir: z.string(),
  mainBranch: z.string(),
  ide: IdeKindSchema.default("cursor"),
});

export const CiLogsResponseSchema = z.object({
  logs: z.string(),
});

export const WorktreeTabParamsSchema = z.object({
  id: z.string().min(1),
  tabId: z.string(),
});

export const CreateTabResponseSchema = z.object({
  tab: WorktreeTabSchema,
});

export const WorktreeIdParamsSchema = z.object({
  id: z.string().min(1),
});

export const WorktreePortParamsSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
});

export const RegisterWorktreePortRequestSchema = z.object({
  label: z.string(),
  port: z.number().int().min(1).max(65535).optional(),
  keep: z.boolean().optional(),
});

export const RegisteredPortSchema = z.object({
  label: z.string(),
  port: z.number().int(),
  keep: z.boolean(),
});

export const RegisterWorktreePortResponseSchema = RegisteredPortSchema;

export const WorktreePortListResponseSchema = z.object({
  ports: z.array(RegisteredPortSchema.extend({ running: z.boolean() })),
});

export const WorktreePaneParamsSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
});

export const CreateWorktreePaneRequestSchema = z.object({
  label: z.string(),
  command: z.string().min(1),
});

/** `profile`: a pane of the worktree's profile layout (agent, shell…); `command`: one `webmux pane add` started. */
export const WorktreePaneSourceSchema = z.enum(["profile", "command"]);

export const WorktreePaneSchema = z.object({
  label: z.string(),
  paneId: z.string(),
  source: WorktreePaneSourceSchema,
  running: z.boolean(),
  /** Exit status once the command exited; null while it runs or when a signal ended it. */
  exitCode: z.number().int().nullable(),
  command: z.string().nullable(),
});

export const WorktreePaneListResponseSchema = z.object({
  panes: z.array(WorktreePaneSchema),
});

export const WorktreePaneOutputQuerySchema = z.object({
  lines: NumberLikePathParamSchema.pipe(z.number().int().min(1)).optional(),
});

/** A pane with its last output lines. */
export const WorktreePaneOutputSchema = WorktreePaneSchema.extend({
  lines: z.array(z.string()),
});

export const RemoveWorktreePaneResponseSchema = z.object({
  removed: z.string(),
  /** Processes of the pane's process group still alive after SIGKILL. */
  processesLeft: z.boolean(),
});

export const ArtifactKindSchema = z.enum(["markdown", "html", "text", "image"]);

export const WorktreeArtifactParamsSchema = z.object({
  id: z.string().min(1),
  artifactId: z.string().min(1),
});

export const RegisterWorktreeArtifactRequestSchema = z.object({
  path: z.string().min(1),
  title: z.string().optional(),
});

/** An artifact as persisted in the worktree's `artifacts.json`. */
export const WorktreeArtifactRecordSchema = z.object({
  id: z.string(),
  path: z.string(),
  title: z.string(),
  kind: ArtifactKindSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** An artifact as served, with a stat of its file taken at read time and the
 *  dashboard link that opens it in the viewer. */
export const WorktreeArtifactSchema = WorktreeArtifactRecordSchema.extend({
  url: z.string(),
  exists: z.boolean(),
  mtimeMs: z.number().nullable(),
  size: z.number().nullable(),
});

export const WorktreeArtifactListResponseSchema = z.object({
  artifacts: z.array(WorktreeArtifactSchema),
});

export const NotificationIdParamsSchema = z.object({
  id: NumberLikePathParamSchema,
});

export const AgentIdParamsSchema = z.object({
  id: AgentIdSchema,
});

export const BuiltInAgentIdParamsSchema = z.object({
  id: BuiltInAgentIdSchema,
});

export const CiLogsParamsSchema = z.object({
  jobId: NumberLikePathParamSchema,
});

export const CiLogsQuerySchema = z.object({
  /** The `PrEntry.repo` of the job's PR; the project's own repo when absent. */
  repo: z.string().optional(),
});

export const ProjectSummarySchema = z.object({
  prefix: z.string(),
  name: z.string(),
  path: z.string(),
  /** True while at least one client has a terminal/agent WebSocket open on this
   *  project (i.e. it is currently being viewed). */
  active: z.boolean(),
});

export const ProjectsResponseSchema = z.object({
  projects: z.array(ProjectSummarySchema),
});

/** One project's worktrees, as returned by the hub's all-projects listing.
 *  `error` is set (and `worktrees` empty) when that project's snapshot failed. */
export const ProjectWorktreesSchema = z.object({
  prefix: z.string(),
  name: z.string(),
  worktrees: z.array(ProjectWorktreeSnapshotSchema),
  pendingCreations: z.array(PendingWorktreeCreationSchema).default([]),
  error: z.string().nullable(),
});

/** Only the dashboard polls this listing, so every call counts as dashboard
 *  activity (which drives the per-project PR polling cadence). `focus` is the
 *  project the dashboard is showing; an empty or unknown prefix is ignored. */
export const AllProjectWorktreesQuerySchema = z.object({
  focus: z.string().optional(),
});

export const AllProjectWorktreesResponseSchema = z.object({
  projects: z.array(ProjectWorktreesSchema),
});

export const AddProjectRequestSchema = z.object({
  path: z.string().min(1),
});

/** Adding a repo that has no config writes the default `.webmux.yaml` and
 *  registers the project in the same request. `createdConfig` says whether
 *  that file was written now; `configPath` is the project's config file. */
export const AddProjectResponseSchema = z.object({
  project: ProjectSummarySchema,
  createdConfig: z.boolean(),
  configPath: z.string(),
});

export const ProjectPrefixParamsSchema = z.object({
  prefix: z.string(),
});

export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
export type ProjectsResponse = z.infer<typeof ProjectsResponseSchema>;
export type ProjectWorktrees = z.infer<typeof ProjectWorktreesSchema>;
export type AllProjectWorktreesQuery = z.infer<typeof AllProjectWorktreesQuerySchema>;
export type AllProjectWorktreesResponse = z.infer<typeof AllProjectWorktreesResponseSchema>;
export type AddProjectRequest = z.infer<typeof AddProjectRequestSchema>;
export type AddProjectResponse = z.infer<typeof AddProjectResponseSchema>;

export type BuiltInAgentId = z.infer<typeof BuiltInAgentIdSchema>;
export type AgentId = z.infer<typeof AgentIdSchema>;
export type AgentKind = z.infer<typeof AgentKindSchema>;
export type IdeKind = z.infer<typeof IdeKindSchema>;
export type AgentCapabilities = z.infer<typeof AgentCapabilitiesSchema>;
export type AgentSummary = z.infer<typeof AgentSummarySchema>;
export type AgentDetails = z.infer<typeof AgentDetailsSchema>;
export type AgentListResponse = z.infer<typeof AgentListResponseSchema>;
export type UpsertCustomAgentRequest = z.infer<typeof UpsertCustomAgentRequestSchema>;
export type AgentResponse = z.infer<typeof AgentResponseSchema>;
export type ValidateCustomAgentResponse = z.infer<typeof ValidateCustomAgentResponseSchema>;
export type WorktreeCreateMode = z.infer<typeof WorktreeCreateModeSchema>;
export type LinearIssueId = z.infer<typeof LinearIssueIdSchema>;
export type FromLinearInput = z.infer<typeof FromLinearInputSchema>;
export type FromJiraInput = z.infer<typeof FromJiraInputSchema>;
export type WorktreeCreationPhase = z.infer<typeof WorktreeCreationPhaseSchema>;
export type AvailableBranch = z.infer<typeof AvailableBranchSchema>;
// Keep this manual so frontend callers pass booleans instead of raw `"true"`/`"false"` query literals.
export type AvailableBranchesQuery = { includeRemote?: boolean };
export type BranchListResponse = z.infer<typeof BranchListResponseSchema>;
export type CreateWorktreeRequest = z.infer<typeof CreateWorktreeRequestSchema>;
export type OpenWorktreeRequest = z.infer<typeof OpenWorktreeRequestSchema>;
export type CreateWorktreeResponse = z.infer<typeof CreateWorktreeResponseSchema>;
export type TmuxTarget = z.infer<typeof TmuxTargetSchema>;
export type OpenWorktreeResponse = z.infer<typeof OpenWorktreeResponseSchema>;
export type RemoveWorktreeRequest = z.infer<typeof RemoveWorktreeRequestSchema>;
export type RemoveWorktreeResponse = z.infer<typeof RemoveWorktreeResponseSchema>;
export type PruneWorktreesRequest = z.infer<typeof PruneWorktreesRequestSchema>;
export type PruneWorktreesResponse = z.infer<typeof PruneWorktreesResponseSchema>;
export type SetWorktreeArchivedRequest = z.infer<typeof SetWorktreeArchivedRequestSchema>;
export type SetWorktreeArchivedResponse = z.infer<typeof SetWorktreeArchivedResponseSchema>;
export type SetWorktreeLabelRequest = z.infer<typeof SetWorktreeLabelRequestSchema>;
export type SetWorktreeLabelResponse = z.infer<typeof SetWorktreeLabelResponseSchema>;
export type SetWorktreeProfileRequest = z.infer<typeof SetWorktreeProfileRequestSchema>;
export type SetWorktreeProfileResponse = z.infer<typeof SetWorktreeProfileResponseSchema>;
export type ToggleEnabledRequest = z.infer<typeof ToggleEnabledRequestSchema>;
export type SendWorktreePromptRequest = z.infer<typeof SendWorktreePromptRequestSchema>;
export type SendWorktreePromptResponse = z.infer<typeof SendWorktreePromptResponseSchema>;
export type PullMainRequest = z.infer<typeof PullMainRequestSchema>;
export type PullMainResult = z.infer<typeof PullMainResponseSchema>;
export type ServiceStatus = z.infer<typeof ServiceStatusSchema>;
export type PrComment = z.infer<typeof PrCommentSchema>;
export type CiCheck = z.infer<typeof CiCheckSchema>;
export type PrEntry = z.infer<typeof PrEntrySchema>;
export type PrStack = z.infer<typeof PrStackSchema>;
export type PrStackLayer = z.infer<typeof PrStackLayerSchema>;
export type LinearIssueLabel = z.infer<typeof LinearIssueLabelSchema>;
export type LinearIssueState = z.infer<typeof LinearIssueStateSchema>;
export type LinkedLinearIssue = z.infer<typeof LinkedLinearIssueSchema>;
export type LinearIssue = z.infer<typeof LinearIssueSchema>;
export type LinearIssueAvailability = z.infer<typeof LinearIssueAvailabilitySchema>;
export type LinearIssuesResponse = z.infer<typeof LinearIssuesResponseSchema>;
export type JiraIssueStatus = z.infer<typeof JiraIssueStatusSchema>;
export type LinkedJiraIssue = z.infer<typeof LinkedJiraIssueSchema>;
export type JiraIssue = z.infer<typeof JiraIssueSchema>;
export type JiraIssueAvailability = z.infer<typeof JiraIssueAvailabilitySchema>;
export type JiraIssuesResponse = z.infer<typeof JiraIssuesResponseSchema>;
export type WorktreeCreationState = z.infer<typeof WorktreeCreationStateSchema>;
export type AppNotification = z.infer<typeof AppNotificationSchema>;
export type NotificationDismissal = z.infer<typeof NotificationDismissalSchema>;
export type ProjectWorktreeSnapshot = z.infer<typeof ProjectWorktreeSnapshotSchema>;
export type WorktreeTab = z.infer<typeof WorktreeTabSchema>;
export type WorktreeTabParams = z.infer<typeof WorktreeTabParamsSchema>;
export type CreateTabResponse = z.infer<typeof CreateTabResponseSchema>;
export type WorktreeIdParams = z.infer<typeof WorktreeIdParamsSchema>;
export type WorktreePortParams = z.infer<typeof WorktreePortParamsSchema>;
export type RegisterWorktreePortRequest = z.infer<typeof RegisterWorktreePortRequestSchema>;
export type RegisterWorktreePortResponse = z.infer<typeof RegisterWorktreePortResponseSchema>;
export type WorktreePortListResponse = z.infer<typeof WorktreePortListResponseSchema>;
export type WorktreePaneParams = z.infer<typeof WorktreePaneParamsSchema>;
export type CreateWorktreePaneRequest = z.infer<typeof CreateWorktreePaneRequestSchema>;
export type WorktreePaneSource = z.infer<typeof WorktreePaneSourceSchema>;
export type WorktreePane = z.infer<typeof WorktreePaneSchema>;
export type WorktreePaneListResponse = z.infer<typeof WorktreePaneListResponseSchema>;
export type WorktreePaneOutputQuery = z.infer<typeof WorktreePaneOutputQuerySchema>;
export type WorktreePaneOutput = z.infer<typeof WorktreePaneOutputSchema>;
export type RemoveWorktreePaneResponse = z.infer<typeof RemoveWorktreePaneResponseSchema>;
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;
export type WorktreeArtifactParams = z.infer<typeof WorktreeArtifactParamsSchema>;
export type RegisterWorktreeArtifactRequest = z.infer<typeof RegisterWorktreeArtifactRequestSchema>;
export type WorktreeArtifactRecord = z.infer<typeof WorktreeArtifactRecordSchema>;
export type WorktreeArtifact = z.infer<typeof WorktreeArtifactSchema>;
export type WorktreeArtifactListResponse = z.infer<typeof WorktreeArtifactListResponseSchema>;
export type PendingWorktreeCreation = z.infer<typeof PendingWorktreeCreationSchema>;
export type ProjectSnapshot = z.infer<typeof ProjectSnapshotSchema>;
export type WorktreeListResponse = z.infer<typeof WorktreeListResponseSchema>;
export type UnpushedCommit = z.infer<typeof UnpushedCommitSchema>;
export type WorktreeBranchDiff = z.infer<typeof WorktreeBranchDiffSchema>;
export type WorktreeDiffResponse = z.infer<typeof WorktreeDiffResponseSchema>;
export type ProfileConfig = z.infer<typeof ProfileConfigSchema>;
export type LinkedRepoInfo = z.infer<typeof LinkedRepoInfoSchema>;
export type AppConfig = z.infer<typeof AppConfigSchema>;
export type CiLogsResponse = z.infer<typeof CiLogsResponseSchema>;
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;
export type OkResponse = z.infer<typeof OkResponseSchema>;
export type EnabledResponse = z.infer<typeof EnabledResponseSchema>;
