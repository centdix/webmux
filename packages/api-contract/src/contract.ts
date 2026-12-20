import { initContract } from "@ts-rest/core";
import {
  AgentChatCancelResponseSchema,
  AgentChatEditQueuedRequestSchema,
  AgentChatElicitationAnswerRequestSchema,
  AgentChatHistoryQuerySchema,
  AgentChatHistoryResponseSchema,
  AgentChatPermissionAnswerRequestSchema,
  AgentChatQueuedParamsSchema,
  AgentChatRequestParamsSchema,
  AgentChatResumeRequestSchema,
  AgentChatSendRequestSchema,
  AgentChatSendResponseSchema,
  AgentChatSessionListResponseSchema,
  AgentChatSessionSchema,
  AgentChatSetConfigRequestSchema,
  AgentChatSnapshotSchema,
  AgentChatSubagentParamsSchema,
  AgentChatSubagentQuerySchema,
} from "./agent-chat";
import {
  ActiveChatTurnsResponseSchema,
  GlobalSettingsSchema,
  SetWorktreeAgentModeRequestSchema,
  SetWorktreeAgentModeResponseSchema,
} from "./agent-mode";
import {
  AgentsSendMessageRequestSchema,
  AgentsUiInterruptResponseSchema,
  AgentsUiSendMessageResponseSchema,
  AgentsUiWorktreeConversationResponseSchema,
  AgentIdParamsSchema,
  AgentListResponseSchema,
  AgentResponseSchema,
  AppConfigSchema,
  AvailableBranchesQuerySchema,
  BranchListResponseSchema,
  CiLogsResponseSchema,
  CreateTabResponseSchema,
  CreateWorktreeRequestSchema,
  CreateWorktreeResponseSchema,
  OpenWorktreeRequestSchema,
  OpenWorktreeResponseSchema,
  PruneWorktreesRequestSchema,
  PruneWorktreesResponseSchema,
  RemoveWorktreeRequestSchema,
  RemoveWorktreeResponseSchema,
  EnabledResponseSchema,
  ErrorResponseSchema,
  OkResponseSchema,
  ProjectSnapshotSchema,
  PullMainRequestSchema,
  PullMainResponseSchema,
  RunIdParamsSchema,
  UpsertCustomAgentRequestSchema,
  ValidateCustomAgentResponseSchema,
  SendWorktreePromptRequestSchema,
  SendWorktreePromptResponseSchema,
  SetWorktreeArchivedRequestSchema,
  SetWorktreeArchivedResponseSchema,
  SetWorktreeLabelRequestSchema,
  SetWorktreeLabelResponseSchema,
  SetWorktreeProfileRequestSchema,
  SetWorktreeProfileResponseSchema,
  ToggleEnabledRequestSchema,
  WorktreeDiffResponseSchema,
  WorktreeListResponseSchema,
  WorktreeTabParamsSchema,
  WorktreeIdParamsSchema,
  WorktreePortParamsSchema,
  RegisterWorktreeArtifactRequestSchema,
  WorktreeArtifactListResponseSchema,
  WorktreeArtifactParamsSchema,
  WorktreeArtifactSchema,
  RegisterWorktreePortRequestSchema,
  RegisterWorktreePortResponseSchema,
  WorktreePortListResponseSchema,
  CreateWorktreePaneRequestSchema,
  RemoveWorktreePaneResponseSchema,
  WorktreePaneListResponseSchema,
  WorktreePaneOutputQuerySchema,
  WorktreePaneOutputSchema,
  WorktreePaneParamsSchema,
  NotificationIdParamsSchema,
  LinearIssuesResponseSchema,
  ProjectsResponseSchema,
  AllProjectWorktreesQuerySchema,
  AllProjectWorktreesResponseSchema,
  AddProjectRequestSchema,
  AddProjectResponseSchema,
  ProjectPrefixParamsSchema,
} from "./schemas";

const c = initContract();

/** Hub routes: absolute paths, global to the server (no project scope). */
export const hubApiPaths = {
  fetchProjects: "/api/projects",
  addProject: "/api/projects",
  fetchAllProjectWorktrees: "/api/projects/worktrees",
  removeProject: "/api/projects/:prefix",
  streamNotifications: "/api/notifications/stream",
  fetchAgents: "/api/agents",
  createAgent: "/api/agents",
  updateAgent: "/api/agents/:id",
  deleteAgent: "/api/agents/:id",
  validateAgent: "/api/agents/validate",
  fetchActiveChatTurns: "/api/chat/turns",
  fetchSettings: "/api/settings",
  updateSettings: "/api/settings",
} as const;

/** Mount point of one project's routes on the shared server. */
export const PROJECT_API_ROOT = "/api/projects";

/** Base path of one project's routes: every `projectApiPaths` entry is relative to it. */
export function projectApiBasePath(project: string): string {
  return `${PROJECT_API_ROOT}/${encodeURIComponent(project)}`;
}

/** Project routes: paths relative to `projectApiBasePath(project)`. */
export const projectApiPaths = {
  fetchConfig: "/config",
  fetchAvailableBranches: "/branches",
  fetchBaseBranches: "/base-branches",
  fetchProject: "/project",
  attachAgentsWorktreeConversation: "/agents/worktrees/:id/attach",
  fetchAgentsWorktreeConversationHistory: "/agents/worktrees/:id/history",
  sendAgentsWorktreeConversationMessage: "/agents/worktrees/:id/messages",
  interruptAgentsWorktreeConversation: "/agents/worktrees/:id/interrupt",
  streamAgentsWorktreeConversation: "/ws/agents/worktrees/:id",
  attachAgentChat: "/agents/worktrees/:id/chat/attach",
  fetchAgentChatHistory: "/agents/worktrees/:id/chat/history",
  fetchAgentChatSubagent: "/agents/worktrees/:id/chat/subagents/:toolCallId",
  sendAgentChatMessage: "/agents/worktrees/:id/chat/messages",
  cancelAgentChatTurn: "/agents/worktrees/:id/chat/cancel",
  agentChatQueuedMessage: "/agents/worktrees/:id/chat/queue/:queuedId",
  sendAgentChatQueuedMessage: "/agents/worktrees/:id/chat/queue/:queuedId/send",
  answerAgentChatPermission: "/agents/worktrees/:id/chat/permissions/:requestId",
  answerAgentChatElicitation: "/agents/worktrees/:id/chat/elicitations/:requestId",
  setAgentChatConfigOption: "/agents/worktrees/:id/chat/config",
  newAgentChatSession: "/agents/worktrees/:id/chat/new",
  fetchAgentChatSessions: "/agents/worktrees/:id/chat/sessions",
  resumeAgentChatSession: "/agents/worktrees/:id/chat/resume",
  streamAgentChat: "/ws/agents/worktrees/:id/chat",
  setWorktreeAgentMode: "/agents/worktrees/:id/mode",
  fetchWorktrees: "/worktrees",
  createWorktree: "/worktrees",
  pruneWorktrees: "/worktrees/prune",
  removeWorktree: "/worktrees/:id",
  openWorktree: "/worktrees/:id/open",
  fetchNativeTerminalLaunch: "/worktrees/:id/terminal-launch",
  closeWorktree: "/worktrees/:id/close",
  refreshWorktreeAgentTerminal: "/worktrees/:id/agent-terminal/refresh",
  setWorktreeArchived: "/worktrees/:id/archive",
  setWorktreeLabel: "/worktrees/:id/label",
  setWorktreeProfile: "/worktrees/:id/profile",
  sendWorktreePrompt: "/worktrees/:id/send",
  createWorktreeTab: "/worktrees/:id/tabs",
  selectWorktreeTab: "/worktrees/:id/tabs/:tabId/select",
  deleteWorktreeTab: "/worktrees/:id/tabs/:tabId",
  worktreePorts: "/worktrees/:id/ports",
  deleteWorktreePort: "/worktrees/:id/ports/:label",
  worktreePanes: "/worktrees/:id/panes",
  deleteWorktreePane: "/worktrees/:id/panes/:label",
  fetchWorktreePaneOutput: "/worktrees/:id/panes/:label/output",
  worktreeArtifacts: "/worktrees/:id/artifacts",
  deleteWorktreeArtifact: "/worktrees/:id/artifacts/:artifactId",
  fetchWorktreeArtifactContent: "/worktrees/:id/artifacts/:artifactId/content",
  fetchWorktreeDiff: "/worktrees/:id/diff",
  fetchLinearIssues: "/linear/issues",
  setLinearAutoCreate: "/linear/auto-create",
  setAutoRemoveOnMerge: "/github/auto-remove-on-merge",
  pullMain: "/pull-main",
  fetchCiLogs: "/ci-logs/:runId",
  dismissNotification: "/notifications/:id/dismiss",
  streamTerminal: "/ws/:id",
  uploadWorktreeFiles: "/worktrees/:id/upload",
  postRuntimeEvent: "/runtime/events",
} as const;

const commonErrorResponses = {
  400: ErrorResponseSchema,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
  500: ErrorResponseSchema,
  502: ErrorResponseSchema,
  503: ErrorResponseSchema,
} as const;

export const projectContract = c.router(
  {
    fetchConfig: {
      method: "GET",
      path: projectApiPaths.fetchConfig,
      responses: {
        200: AppConfigSchema,
      },
    },
    fetchAvailableBranches: {
      method: "GET",
      path: projectApiPaths.fetchAvailableBranches,
      query: AvailableBranchesQuerySchema,
      responses: {
        200: BranchListResponseSchema,
        400: ErrorResponseSchema,
        500: ErrorResponseSchema,
      },
    },
    fetchBaseBranches: {
      method: "GET",
      path: projectApiPaths.fetchBaseBranches,
      responses: {
        200: BranchListResponseSchema,
        500: ErrorResponseSchema,
      },
    },
    fetchProject: {
      method: "GET",
      path: projectApiPaths.fetchProject,
      responses: {
        200: ProjectSnapshotSchema,
        500: ErrorResponseSchema,
        502: ErrorResponseSchema,
      },
    },
    attachAgentsWorktreeConversation: {
      method: "POST",
      path: projectApiPaths.attachAgentsWorktreeConversation,
      pathParams: WorktreeIdParamsSchema,
      body: c.noBody(),
      responses: {
        200: AgentsUiWorktreeConversationResponseSchema,
        ...commonErrorResponses,
      },
    },
    fetchAgentsWorktreeConversationHistory: {
      method: "GET",
      path: projectApiPaths.fetchAgentsWorktreeConversationHistory,
      pathParams: WorktreeIdParamsSchema,
      responses: {
        200: AgentsUiWorktreeConversationResponseSchema,
        ...commonErrorResponses,
      },
    },
    sendAgentsWorktreeConversationMessage: {
      method: "POST",
      path: projectApiPaths.sendAgentsWorktreeConversationMessage,
      pathParams: WorktreeIdParamsSchema,
      body: AgentsSendMessageRequestSchema,
      responses: {
        200: AgentsUiSendMessageResponseSchema,
        ...commonErrorResponses,
      },
    },
    interruptAgentsWorktreeConversation: {
      method: "POST",
      path: projectApiPaths.interruptAgentsWorktreeConversation,
      pathParams: WorktreeIdParamsSchema,
      body: c.noBody(),
      responses: {
        200: AgentsUiInterruptResponseSchema,
        ...commonErrorResponses,
      },
    },
    attachAgentChat: {
      method: "POST",
      path: projectApiPaths.attachAgentChat,
      pathParams: WorktreeIdParamsSchema,
      body: c.noBody(),
      responses: {
        200: AgentChatSnapshotSchema,
        ...commonErrorResponses,
      },
    },
    fetchAgentChatHistory: {
      method: "GET",
      path: projectApiPaths.fetchAgentChatHistory,
      pathParams: WorktreeIdParamsSchema,
      query: AgentChatHistoryQuerySchema,
      responses: {
        200: AgentChatHistoryResponseSchema,
        ...commonErrorResponses,
      },
    },
    fetchAgentChatSubagent: {
      method: "GET",
      path: projectApiPaths.fetchAgentChatSubagent,
      pathParams: AgentChatSubagentParamsSchema,
      query: AgentChatSubagentQuerySchema,
      responses: {
        200: AgentChatHistoryResponseSchema,
        ...commonErrorResponses,
      },
    },
    sendAgentChatMessage: {
      method: "POST",
      path: projectApiPaths.sendAgentChatMessage,
      pathParams: WorktreeIdParamsSchema,
      body: AgentChatSendRequestSchema,
      responses: {
        200: AgentChatSendResponseSchema,
        ...commonErrorResponses,
      },
    },
    cancelAgentChatTurn: {
      method: "POST",
      path: projectApiPaths.cancelAgentChatTurn,
      pathParams: WorktreeIdParamsSchema,
      body: c.noBody(),
      responses: {
        200: AgentChatCancelResponseSchema,
        ...commonErrorResponses,
      },
    },
    editAgentChatQueuedMessage: {
      method: "PATCH",
      path: projectApiPaths.agentChatQueuedMessage,
      pathParams: AgentChatQueuedParamsSchema,
      body: AgentChatEditQueuedRequestSchema,
      responses: {
        200: OkResponseSchema,
        ...commonErrorResponses,
      },
    },
    cancelAgentChatQueuedMessage: {
      method: "DELETE",
      path: projectApiPaths.agentChatQueuedMessage,
      pathParams: AgentChatQueuedParamsSchema,
      responses: {
        200: OkResponseSchema,
        ...commonErrorResponses,
      },
    },
    sendAgentChatQueuedMessage: {
      method: "POST",
      path: projectApiPaths.sendAgentChatQueuedMessage,
      pathParams: AgentChatQueuedParamsSchema,
      body: c.noBody(),
      responses: {
        200: AgentChatSendResponseSchema,
        ...commonErrorResponses,
      },
    },
    answerAgentChatPermission: {
      method: "POST",
      path: projectApiPaths.answerAgentChatPermission,
      pathParams: AgentChatRequestParamsSchema,
      body: AgentChatPermissionAnswerRequestSchema,
      responses: {
        200: OkResponseSchema,
        ...commonErrorResponses,
      },
    },
    answerAgentChatElicitation: {
      method: "POST",
      path: projectApiPaths.answerAgentChatElicitation,
      pathParams: AgentChatRequestParamsSchema,
      body: AgentChatElicitationAnswerRequestSchema,
      responses: {
        200: OkResponseSchema,
        ...commonErrorResponses,
      },
    },
    setAgentChatConfigOption: {
      method: "POST",
      path: projectApiPaths.setAgentChatConfigOption,
      pathParams: WorktreeIdParamsSchema,
      body: AgentChatSetConfigRequestSchema,
      responses: {
        200: AgentChatSessionSchema,
        ...commonErrorResponses,
      },
    },
    newAgentChatSession: {
      method: "POST",
      path: projectApiPaths.newAgentChatSession,
      pathParams: WorktreeIdParamsSchema,
      body: c.noBody(),
      responses: {
        200: AgentChatSnapshotSchema,
        ...commonErrorResponses,
      },
    },
    fetchAgentChatSessions: {
      method: "GET",
      path: projectApiPaths.fetchAgentChatSessions,
      pathParams: WorktreeIdParamsSchema,
      responses: {
        200: AgentChatSessionListResponseSchema,
        ...commonErrorResponses,
      },
    },
    resumeAgentChatSession: {
      method: "POST",
      path: projectApiPaths.resumeAgentChatSession,
      pathParams: WorktreeIdParamsSchema,
      body: AgentChatResumeRequestSchema,
      responses: {
        200: AgentChatSnapshotSchema,
        ...commonErrorResponses,
      },
    },
    fetchWorktrees: {
      method: "GET",
      path: projectApiPaths.fetchWorktrees,
      responses: {
        200: WorktreeListResponseSchema,
        500: ErrorResponseSchema,
        502: ErrorResponseSchema,
      },
    },
    createWorktree: {
      method: "POST",
      path: projectApiPaths.createWorktree,
      body: CreateWorktreeRequestSchema,
      responses: {
        201: CreateWorktreeResponseSchema,
        ...commonErrorResponses,
      },
    },
    pruneWorktrees: {
      method: "POST",
      path: projectApiPaths.pruneWorktrees,
      body: PruneWorktreesRequestSchema,
      responses: {
        200: PruneWorktreesResponseSchema,
        ...commonErrorResponses,
      },
    },
    removeWorktree: {
      method: "DELETE",
      path: projectApiPaths.removeWorktree,
      pathParams: WorktreeIdParamsSchema,
      body: RemoveWorktreeRequestSchema,
      responses: {
        200: RemoveWorktreeResponseSchema,
        ...commonErrorResponses,
      },
    },
    openWorktree: {
      method: "POST",
      path: projectApiPaths.openWorktree,
      pathParams: WorktreeIdParamsSchema,
      body: OpenWorktreeRequestSchema,
      responses: {
        200: OpenWorktreeResponseSchema,
        ...commonErrorResponses,
      },
    },
    closeWorktree: {
      method: "POST",
      path: projectApiPaths.closeWorktree,
      pathParams: WorktreeIdParamsSchema,
      body: c.noBody(),
      responses: {
        200: OkResponseSchema,
        ...commonErrorResponses,
      },
    },
    refreshWorktreeAgentTerminal: {
      method: "POST",
      path: projectApiPaths.refreshWorktreeAgentTerminal,
      pathParams: WorktreeIdParamsSchema,
      body: c.noBody(),
      responses: {
        200: OkResponseSchema,
        ...commonErrorResponses,
      },
    },
    setWorktreeArchived: {
      method: "PUT",
      path: projectApiPaths.setWorktreeArchived,
      pathParams: WorktreeIdParamsSchema,
      body: SetWorktreeArchivedRequestSchema,
      responses: {
        200: SetWorktreeArchivedResponseSchema,
        ...commonErrorResponses,
      },
    },
    setWorktreeLabel: {
      method: "PUT",
      path: projectApiPaths.setWorktreeLabel,
      pathParams: WorktreeIdParamsSchema,
      body: SetWorktreeLabelRequestSchema,
      responses: {
        200: SetWorktreeLabelResponseSchema,
        ...commonErrorResponses,
      },
    },
    setWorktreeProfile: {
      method: "PUT",
      path: projectApiPaths.setWorktreeProfile,
      pathParams: WorktreeIdParamsSchema,
      body: SetWorktreeProfileRequestSchema,
      responses: {
        200: SetWorktreeProfileResponseSchema,
        ...commonErrorResponses,
      },
    },
    setWorktreeAgentMode: {
      method: "POST",
      path: projectApiPaths.setWorktreeAgentMode,
      pathParams: WorktreeIdParamsSchema,
      body: SetWorktreeAgentModeRequestSchema,
      responses: {
        200: SetWorktreeAgentModeResponseSchema,
        ...commonErrorResponses,
      },
    },
    sendWorktreePrompt: {
      method: "POST",
      path: projectApiPaths.sendWorktreePrompt,
      pathParams: WorktreeIdParamsSchema,
      body: SendWorktreePromptRequestSchema,
      responses: {
        200: SendWorktreePromptResponseSchema,
        ...commonErrorResponses,
      },
    },
    createWorktreeTab: {
      method: "POST",
      path: projectApiPaths.createWorktreeTab,
      pathParams: WorktreeIdParamsSchema,
      body: c.noBody(),
      responses: {
        201: CreateTabResponseSchema,
        ...commonErrorResponses,
      },
    },
    selectWorktreeTab: {
      method: "POST",
      path: projectApiPaths.selectWorktreeTab,
      pathParams: WorktreeTabParamsSchema,
      body: c.noBody(),
      responses: {
        200: OkResponseSchema,
        ...commonErrorResponses,
      },
    },
    deleteWorktreeTab: {
      method: "DELETE",
      path: projectApiPaths.deleteWorktreeTab,
      pathParams: WorktreeTabParamsSchema,
      responses: {
        200: OkResponseSchema,
        ...commonErrorResponses,
      },
    },
    registerWorktreePort: {
      method: "POST",
      path: projectApiPaths.worktreePorts,
      pathParams: WorktreeIdParamsSchema,
      body: RegisterWorktreePortRequestSchema,
      responses: {
        200: RegisterWorktreePortResponseSchema,
        ...commonErrorResponses,
      },
    },
    fetchWorktreePorts: {
      method: "GET",
      path: projectApiPaths.worktreePorts,
      pathParams: WorktreeIdParamsSchema,
      responses: {
        200: WorktreePortListResponseSchema,
        ...commonErrorResponses,
      },
    },
    deleteWorktreePort: {
      method: "DELETE",
      path: projectApiPaths.deleteWorktreePort,
      pathParams: WorktreePortParamsSchema,
      responses: {
        200: OkResponseSchema,
        ...commonErrorResponses,
      },
    },
    createWorktreePane: {
      method: "POST",
      path: projectApiPaths.worktreePanes,
      pathParams: WorktreeIdParamsSchema,
      body: CreateWorktreePaneRequestSchema,
      responses: {
        200: WorktreePaneOutputSchema,
        ...commonErrorResponses,
      },
    },
    fetchWorktreePanes: {
      method: "GET",
      path: projectApiPaths.worktreePanes,
      pathParams: WorktreeIdParamsSchema,
      responses: {
        200: WorktreePaneListResponseSchema,
        ...commonErrorResponses,
      },
    },
    fetchWorktreePaneOutput: {
      method: "GET",
      path: projectApiPaths.fetchWorktreePaneOutput,
      pathParams: WorktreePaneParamsSchema,
      query: WorktreePaneOutputQuerySchema,
      responses: {
        200: WorktreePaneOutputSchema,
        ...commonErrorResponses,
      },
    },
    deleteWorktreePane: {
      method: "DELETE",
      path: projectApiPaths.deleteWorktreePane,
      pathParams: WorktreePaneParamsSchema,
      responses: {
        200: RemoveWorktreePaneResponseSchema,
        ...commonErrorResponses,
      },
    },
    registerWorktreeArtifact: {
      method: "POST",
      path: projectApiPaths.worktreeArtifacts,
      pathParams: WorktreeIdParamsSchema,
      body: RegisterWorktreeArtifactRequestSchema,
      responses: {
        200: WorktreeArtifactSchema,
        ...commonErrorResponses,
      },
    },
    fetchWorktreeArtifacts: {
      method: "GET",
      path: projectApiPaths.worktreeArtifacts,
      pathParams: WorktreeIdParamsSchema,
      responses: {
        200: WorktreeArtifactListResponseSchema,
        ...commonErrorResponses,
      },
    },
    deleteWorktreeArtifact: {
      method: "DELETE",
      path: projectApiPaths.deleteWorktreeArtifact,
      pathParams: WorktreeArtifactParamsSchema,
      responses: {
        200: OkResponseSchema,
        ...commonErrorResponses,
      },
    },
    fetchWorktreeDiff: {
      method: "GET",
      path: projectApiPaths.fetchWorktreeDiff,
      pathParams: WorktreeIdParamsSchema,
      responses: {
        200: WorktreeDiffResponseSchema,
        ...commonErrorResponses,
      },
    },
    fetchLinearIssues: {
      method: "GET",
      path: projectApiPaths.fetchLinearIssues,
      responses: {
        200: LinearIssuesResponseSchema,
        500: ErrorResponseSchema,
        502: ErrorResponseSchema,
      },
    },
    setLinearAutoCreate: {
      method: "PUT",
      path: projectApiPaths.setLinearAutoCreate,
      body: ToggleEnabledRequestSchema,
      responses: {
        200: EnabledResponseSchema,
        ...commonErrorResponses,
      },
    },
    setAutoRemoveOnMerge: {
      method: "PUT",
      path: projectApiPaths.setAutoRemoveOnMerge,
      body: ToggleEnabledRequestSchema,
      responses: {
        200: EnabledResponseSchema,
        ...commonErrorResponses,
      },
    },
    pullMain: {
      method: "POST",
      path: projectApiPaths.pullMain,
      body: PullMainRequestSchema,
      responses: {
        200: PullMainResponseSchema,
        ...commonErrorResponses,
      },
    },
    fetchCiLogs: {
      method: "GET",
      path: projectApiPaths.fetchCiLogs,
      pathParams: RunIdParamsSchema,
      responses: {
        200: CiLogsResponseSchema,
        ...commonErrorResponses,
      },
    },
    dismissNotification: {
      method: "POST",
      path: projectApiPaths.dismissNotification,
      pathParams: NotificationIdParamsSchema,
      body: c.noBody(),
      responses: {
        200: OkResponseSchema,
        400: ErrorResponseSchema,
        404: ErrorResponseSchema,
      },
    },
  },
  {
    strictStatusCodes: true,
  },
);

export const hubContract = c.router(
  {
    fetchProjects: {
      method: "GET",
      path: hubApiPaths.fetchProjects,
      responses: {
        200: ProjectsResponseSchema,
        500: ErrorResponseSchema,
      },
    },
    addProject: {
      method: "POST",
      path: hubApiPaths.addProject,
      body: AddProjectRequestSchema,
      responses: {
        200: AddProjectResponseSchema,
        400: ErrorResponseSchema,
        500: ErrorResponseSchema,
      },
    },
    fetchActiveChatTurns: {
      method: "GET",
      path: hubApiPaths.fetchActiveChatTurns,
      responses: {
        200: ActiveChatTurnsResponseSchema,
        500: ErrorResponseSchema,
      },
    },
    fetchAllProjectWorktrees: {
      method: "GET",
      path: hubApiPaths.fetchAllProjectWorktrees,
      query: AllProjectWorktreesQuerySchema,
      responses: {
        200: AllProjectWorktreesResponseSchema,
        400: ErrorResponseSchema,
        500: ErrorResponseSchema,
      },
    },
    removeProject: {
      method: "DELETE",
      path: hubApiPaths.removeProject,
      pathParams: ProjectPrefixParamsSchema,
      body: c.noBody(),
      responses: {
        200: OkResponseSchema,
        404: ErrorResponseSchema,
        500: ErrorResponseSchema,
      },
    },
    fetchAgents: {
      method: "GET",
      path: hubApiPaths.fetchAgents,
      responses: {
        200: AgentListResponseSchema,
        500: ErrorResponseSchema,
      },
    },
    createAgent: {
      method: "POST",
      path: hubApiPaths.createAgent,
      body: UpsertCustomAgentRequestSchema,
      responses: {
        200: AgentResponseSchema,
        400: ErrorResponseSchema,
        409: ErrorResponseSchema,
        500: ErrorResponseSchema,
      },
    },
    updateAgent: {
      method: "PUT",
      path: hubApiPaths.updateAgent,
      pathParams: AgentIdParamsSchema,
      body: UpsertCustomAgentRequestSchema,
      responses: {
        200: AgentResponseSchema,
        400: ErrorResponseSchema,
        404: ErrorResponseSchema,
        409: ErrorResponseSchema,
        500: ErrorResponseSchema,
      },
    },
    deleteAgent: {
      method: "DELETE",
      path: hubApiPaths.deleteAgent,
      pathParams: AgentIdParamsSchema,
      body: c.noBody(),
      responses: {
        200: OkResponseSchema,
        400: ErrorResponseSchema,
        404: ErrorResponseSchema,
        500: ErrorResponseSchema,
      },
    },
    fetchSettings: {
      method: "GET",
      path: hubApiPaths.fetchSettings,
      responses: {
        200: GlobalSettingsSchema,
        500: ErrorResponseSchema,
      },
    },
    updateSettings: {
      method: "PUT",
      path: hubApiPaths.updateSettings,
      body: GlobalSettingsSchema,
      responses: {
        200: GlobalSettingsSchema,
        400: ErrorResponseSchema,
        500: ErrorResponseSchema,
      },
    },
    validateAgent: {
      method: "POST",
      path: hubApiPaths.validateAgent,
      body: UpsertCustomAgentRequestSchema,
      responses: {
        200: ValidateCustomAgentResponseSchema,
        400: ErrorResponseSchema,
        500: ErrorResponseSchema,
      },
    },
  },
  {
    strictStatusCodes: true,
  },
);
