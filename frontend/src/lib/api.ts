import {
  AgentChatEventSchema,
  AgentsUiConversationEventSchema,
  AppNotificationSchema,
  NotificationDismissalSchema,
  createHubApi,
  createProjectApi,
  hubApiPaths,
  projectApiBasePath,
  projectApiPaths,
  type ProjectApi,
} from "@webmux/api-contract";
import { pickInitialProject, readLocationHash } from "./project-location";
import { errorMessage, loadLastProject } from "./utils";
import type {
  AddProjectResponse,
  AgentChatElicitationAnswerRequest,
  AgentChatEvent,
  AgentChatHistoryResponse,
  AgentChatSendMode,
  AgentChatSendResponse,
  AgentChatSession,
  AgentChatSessionListResponse,
  AgentChatSnapshot,
  AgentDetails,
  AgentResponse,
  AgentsUiConversationEvent,
  AgentsUiInterruptResponse,
  AgentsUiSendMessageRequest,
  AgentsUiSendMessageResponse,
  AgentsUiWorktreeConversationResponse,
  AppNotification,
  ArtifactContent,
  FileUploadResult,
  InitialProject,
  NotificationDismissal,
  ProjectSummary,
  ProjectWorktreeList,
  ProjectWorktreeSnapshot,
  SendWorktreePromptRequest,
  SendWorktreePromptResponse,
  SetWorktreeAgentModeRequest,
  SetWorktreeAgentModeResponse,
  UpsertCustomAgentRequest,
  ValidateCustomAgentResponse,
  WorktreeArtifact,
  WorktreeInfo,
  WorktreeTab,
} from "./types";

const projectApis = new Map<string, ProjectApi>();

/** Memoised per-project client: every worktree/agent/config call names the
 *  project it targets (no module-level "active project"). */
export function projectApi(project: string): ProjectApi {
  let client = projectApis.get(project);
  if (!client) {
    client = createProjectApi(project);
    projectApis.set(project, client);
  }
  return client;
}

/** Hub client — project list/add/remove are global (no prefix). */
const hubApi = createHubApi();

function mapAgentStatus(status: string): string {
  switch (status) {
    case "creating":
    case "running":
    case "starting":
      return "working";
    case "idle":
      return "waiting";
    case "stopped":
      return "done";
    case "error":
      return "error";
    default:
      return "idle";
  }
}

function mapWorktree(snapshot: ProjectWorktreeSnapshot, project: string): WorktreeInfo {
  return {
    project,
    id: snapshot.id,
    branch: snapshot.branch,
    label: snapshot.label,
    ...(snapshot.baseBranch ? { baseBranch: snapshot.baseBranch } : {}),
    archived: snapshot.archived,
    agent: mapAgentStatus(snapshot.status),
    mux: snapshot.mux ? "✓" : "",
    path: snapshot.path,
    dir: snapshot.dir,
    dirty: snapshot.dirty,
    unpushed: snapshot.unpushed,
    status: snapshot.status,
    elapsed: snapshot.elapsed,
    profile: snapshot.profile,
    agentName: snapshot.agentName,
    agentLabel: snapshot.agentLabel,
    agentTerminalStale: snapshot.agentTerminalStale,
    agentMode: snapshot.agentMode,
    agentWaiting: snapshot.agentWaiting,
    services: snapshot.services,
    paneCount: snapshot.paneCount,
    prs: snapshot.prs,
    linearIssue: snapshot.linearIssue,
    creating: snapshot.creation !== null,
    creationPhase: snapshot.creation?.phase ?? null,
    source: snapshot.source,
    oneshot: snapshot.oneshot,
    tabs: snapshot.tabs,
    activeTabId: snapshot.activeTabId,
  };
}

export async function createWorktreeTab(project: string, worktreeId: string): Promise<WorktreeTab> {
  const response = await projectApi(project).createWorktreeTab({ params: { id: worktreeId } });
  return response.tab;
}

export function selectWorktreeTab(project: string, worktreeId: string, tabId: string): Promise<void> {
  return projectApi(project)
    .selectWorktreeTab({ params: { id: worktreeId, tabId } })
    .then(() => undefined);
}

export function deleteWorktreeTab(project: string, worktreeId: string, tabId: string): Promise<void> {
  return projectApi(project)
    .deleteWorktreeTab({ params: { id: worktreeId, tabId } })
    .then(() => undefined);
}

/** Sends a prompt to the worktree's agent: typed into its pane, or a turn of its chat. */
export function sendWorktreePrompt(
  project: string,
  worktreeId: string,
  body: SendWorktreePromptRequest,
): Promise<SendWorktreePromptResponse> {
  return projectApi(project).sendWorktreePrompt({ params: { id: worktreeId }, body });
}

export async function fetchWorktreeArtifacts(project: string, worktreeId: string): Promise<WorktreeArtifact[]> {
  const response = await projectApi(project).fetchWorktreeArtifacts({ params: { id: worktreeId } });
  return response.artifacts;
}

export async function fetchWorktreeArtifactContent(
  project: string,
  worktreeId: string,
  artifactId: string,
): Promise<ArtifactContent> {
  const path = withWorktreeId(projectApiPaths.fetchWorktreeArtifactContent, worktreeId).replace(
    ":artifactId",
    encodeURIComponent(artifactId),
  );
  const res = await fetch(`${projectApiBasePath(project)}${path}`);
  if (!res.ok) {
    const data: { error?: string } = await res.json().catch(() => ({}));
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return { content: await res.text(), mtimeMs: Number(res.headers.get("X-Artifact-Mtime")) };
}

/** Every project's worktrees in one hub call, in registry order — the
 *  dashboard's single worktree poll. Every poll counts as dashboard activity;
 *  `focus` (the project being shown) speeds up that project's PR sync. */
export async function fetchAllProjectWorktrees(focus?: string): Promise<ProjectWorktreeList[]> {
  const response = await hubApi.fetchAllProjectWorktrees({ query: { focus } });
  return response.projects.map((project) => ({
    prefix: project.prefix,
    name: project.name,
    worktrees: project.worktrees.map((worktree) => mapWorktree(worktree, project.prefix)),
    pendingCreations: project.pendingCreations.map((pending) => ({ ...pending, project: project.prefix })),
    error: project.error,
  }));
}

export async function setWorktreeLabel(
  project: string,
  worktreeId: string,
  label: string | null,
): Promise<string | null> {
  const response = await projectApi(project).setWorktreeLabel({
    params: { id: worktreeId },
    body: { label },
  });
  return response.label;
}

export async function setWorktreeProfile(
  project: string,
  worktreeId: string,
  profile: string,
): Promise<{ profile: string; restarted: boolean }> {
  const response = await projectApi(project).setWorktreeProfile({
    params: { id: worktreeId },
    body: { profile },
  });
  return { profile: response.profile, restarted: response.restarted };
}

export function attachWorktreeConversation(
  project: string,
  worktreeId: string,
): Promise<AgentsUiWorktreeConversationResponse> {
  return projectApi(project).attachAgentsWorktreeConversation({
    params: { id: worktreeId },
  });
}

export function fetchWorktreeConversationHistory(
  project: string,
  worktreeId: string,
): Promise<AgentsUiWorktreeConversationResponse> {
  return projectApi(project).fetchAgentsWorktreeConversationHistory({
    params: { id: worktreeId },
  });
}

export function sendWorktreeConversationMessage(
  project: string,
  worktreeId: string,
  body: AgentsUiSendMessageRequest,
): Promise<AgentsUiSendMessageResponse> {
  return projectApi(project).sendAgentsWorktreeConversationMessage({
    params: { id: worktreeId },
    body,
  });
}

export function interruptWorktreeConversation(project: string, worktreeId: string): Promise<AgentsUiInterruptResponse> {
  return projectApi(project).interruptAgentsWorktreeConversation({
    params: { id: worktreeId },
  });
}

export function refreshWorktreeAgentTerminal(project: string, worktreeId: string): Promise<void> {
  return projectApi(project)
    .refreshWorktreeAgentTerminal({
      params: { id: worktreeId },
    })
    .then(() => undefined);
}

/** Switch who drives the worktree's agent. Throws an `ApiError` with status 409 when a turn or
 *  the agent is running and `interrupt` is not set, or when the worktree cannot chat. */
export function setWorktreeAgentMode(
  project: string,
  worktreeId: string,
  body: SetWorktreeAgentModeRequest,
): Promise<SetWorktreeAgentModeResponse> {
  return projectApi(project).setWorktreeAgentMode({ params: { id: worktreeId }, body });
}

export function attachAgentChat(project: string, worktreeId: string): Promise<AgentChatSnapshot> {
  return projectApi(project).attachAgentChat({ params: { id: worktreeId } });
}

export function fetchAgentChatHistory(
  project: string,
  worktreeId: string,
  before: number,
  limit?: number,
): Promise<AgentChatHistoryResponse> {
  return projectApi(project).fetchAgentChatHistory({
    params: { id: worktreeId },
    query: { before, ...(limit !== undefined ? { limit } : {}) },
  });
}

/** The newest steps of the subagent the tool call `toolCallId` launched. */
export function fetchAgentChatSubagent(
  project: string,
  worktreeId: string,
  toolCallId: string,
): Promise<AgentChatHistoryResponse> {
  return projectApi(project).fetchAgentChatSubagent({ params: { id: worktreeId, toolCallId }, query: {} });
}

/** `mode` only matters while a turn runs (see `composerSendMode`); without it the server picks. */
export function sendAgentChatMessage(
  project: string,
  worktreeId: string,
  text: string,
  mode?: AgentChatSendMode,
): Promise<AgentChatSendResponse> {
  return projectApi(project).sendAgentChatMessage({
    params: { id: worktreeId },
    body: { text, ...(mode ? { mode } : {}) },
  });
}

export async function editAgentChatQueuedMessage(
  project: string,
  worktreeId: string,
  queuedId: string,
  text: string,
): Promise<void> {
  await projectApi(project).editAgentChatQueuedMessage({ params: { id: worktreeId, queuedId }, body: { text } });
}

export async function cancelAgentChatQueuedMessage(
  project: string,
  worktreeId: string,
  queuedId: string,
): Promise<void> {
  await projectApi(project).cancelAgentChatQueuedMessage({ params: { id: worktreeId, queuedId } });
}

/** Send a queued message now: into the running turn, or as a new turn. */
export function sendAgentChatQueuedMessage(
  project: string,
  worktreeId: string,
  queuedId: string,
): Promise<AgentChatSendResponse> {
  return projectApi(project).sendAgentChatQueuedMessage({ params: { id: worktreeId, queuedId } });
}

export async function cancelAgentChatTurn(project: string, worktreeId: string): Promise<boolean> {
  const response = await projectApi(project).cancelAgentChatTurn({ params: { id: worktreeId } });
  return response.cancelled;
}

export async function answerAgentChatPermission(
  project: string,
  worktreeId: string,
  requestId: string,
  optionId: string,
): Promise<void> {
  await projectApi(project).answerAgentChatPermission({ params: { id: worktreeId, requestId }, body: { optionId } });
}

export async function answerAgentChatElicitation(
  project: string,
  worktreeId: string,
  requestId: string,
  answer: AgentChatElicitationAnswerRequest,
): Promise<void> {
  await projectApi(project).answerAgentChatElicitation({ params: { id: worktreeId, requestId }, body: answer });
}

export function setAgentChatConfigOption(
  project: string,
  worktreeId: string,
  configId: string,
  value: string | boolean,
): Promise<AgentChatSession> {
  return projectApi(project).setAgentChatConfigOption({ params: { id: worktreeId }, body: { configId, value } });
}

/** Start a fresh session; any running turn is cancelled. */
export function newAgentChatSession(project: string, worktreeId: string): Promise<AgentChatSnapshot> {
  return projectApi(project).newAgentChatSession({ params: { id: worktreeId } });
}

export function fetchAgentChatSessions(project: string, worktreeId: string): Promise<AgentChatSessionListResponse> {
  return projectApi(project).fetchAgentChatSessions({ params: { id: worktreeId } });
}

export function resumeAgentChatSession(
  project: string,
  worktreeId: string,
  sessionId: string,
): Promise<AgentChatSnapshot> {
  return projectApi(project).resumeAgentChatSession({ params: { id: worktreeId }, body: { sessionId } });
}

function withWorktreeId(path: string, worktreeId: string): string {
  return path.replace(":id", encodeURIComponent(worktreeId));
}

function projectSocketUrl(project: string, path: string): string {
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  return `${protocol}://${window.location.host}${projectApiBasePath(project)}${path}`;
}

export function terminalSocketUrl(project: string, worktreeId: string): string {
  return projectSocketUrl(project, withWorktreeId(projectApiPaths.streamTerminal, worktreeId));
}

export function connectWorktreeConversationStream(
  project: string,
  worktreeId: string,
  callbacks: {
    onEvent: (event: AgentsUiConversationEvent) => void;
    onError: (message: string) => void;
    onClose?: () => void;
  },
): () => void {
  const socket = new WebSocket(
    projectSocketUrl(project, withWorktreeId(projectApiPaths.streamAgentsWorktreeConversation, worktreeId)),
  );
  let closedByClient = false;

  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    try {
      callbacks.onEvent(AgentsUiConversationEventSchema.parse(JSON.parse(event.data)));
    } catch {
      callbacks.onError("Received malformed conversation stream data");
    }
  });

  socket.addEventListener("error", () => {
    callbacks.onError("Conversation stream connection failed");
  });

  socket.addEventListener("close", () => {
    if (!closedByClient) {
      callbacks.onClose?.();
    }
  });

  return () => {
    closedByClient = true;
    socket.close();
  };
}

/** `/ws/agents/worktrees/:id/chat`: a `snapshot` first, then every change. `onClose` fires only when
 *  the server or the network closes the socket, not when the returned function does. */
export function connectAgentChatStream(
  project: string,
  worktreeId: string,
  callbacks: {
    onEvent: (event: AgentChatEvent) => void;
    onError: (message: string) => void;
    onClose: () => void;
  },
): () => void {
  const socket = new WebSocket(projectSocketUrl(project, withWorktreeId(projectApiPaths.streamAgentChat, worktreeId)));
  let closedByClient = false;

  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    const parsed = AgentChatEventSchema.safeParse(JSON.parse(event.data));
    if (parsed.success) callbacks.onEvent(parsed.data);
    else callbacks.onError("Received malformed chat stream data");
  });

  socket.addEventListener("close", (event) => {
    if (closedByClient) return;
    if (event.reason) callbacks.onError(event.reason);
    callbacks.onClose();
  });

  return () => {
    closedByClient = true;
    socket.close();
  };
}

export function fetchAgents(): Promise<AgentDetails[]> {
  return hubApi.fetchAgents().then((response) => response.agents);
}

export function createAgent(body: UpsertCustomAgentRequest): Promise<AgentResponse> {
  return hubApi.createAgent({ body });
}

export function updateAgent(id: string, body: UpsertCustomAgentRequest): Promise<AgentResponse> {
  return hubApi.updateAgent({ params: { id }, body });
}

export function deleteAgent(id: string): Promise<void> {
  return hubApi.deleteAgent({ params: { id } }).then(() => undefined);
}

export function validateAgent(body: UpsertCustomAgentRequest): Promise<ValidateCustomAgentResponse> {
  return hubApi.validateAgent({ body });
}

export async function fetchProjects(): Promise<ProjectSummary[]> {
  const response = await hubApi.fetchProjects();
  return response.projects;
}

export function addProject(path: string): Promise<AddProjectResponse> {
  return hubApi.addProject({ body: { path } });
}

export async function removeProject(prefix: string): Promise<void> {
  await hubApi.removeProject({ params: { prefix } });
}

/** Project to open at boot (see `pickInitialProject`); `none` when nothing is
 *  registered, so the empty state mounts instead of a dashboard whose every
 *  per-project call would 404; `error` when the list itself failed to load. */
export async function resolveInitialProject(): Promise<InitialProject> {
  let projects: ProjectSummary[];
  try {
    projects = await fetchProjects();
  } catch (error) {
    return { kind: "error", message: errorMessage(error) };
  }
  const prefix = pickInitialProject(
    projects.map((project) => project.prefix),
    readLocationHash()?.project ?? null,
    loadLastProject(),
  );
  return prefix ? { kind: "project", prefix } : { kind: "none" };
}

/** Subscribe to the hub's merged notification stream: every project's
 *  notifications and dismissals, each naming its project. */
export function subscribeNotifications(
  onNotification: (n: AppNotification) => void,
  onDismiss: (dismissal: NotificationDismissal) => void,
  onInitial?: (n: AppNotification) => void,
): () => void {
  const es = new EventSource(hubApiPaths.streamNotifications);

  es.addEventListener("initial", (e: MessageEvent) => {
    try {
      onInitial?.(AppNotificationSchema.parse(JSON.parse(e.data)));
    } catch {
      /* ignore malformed SSE data */
    }
  });

  es.addEventListener("notification", (e: MessageEvent) => {
    try {
      onNotification(AppNotificationSchema.parse(JSON.parse(e.data)));
    } catch {
      /* ignore malformed SSE data */
    }
  });

  es.addEventListener("dismiss", (e: MessageEvent) => {
    try {
      onDismiss(NotificationDismissalSchema.parse(JSON.parse(e.data)));
    } catch {
      /* ignore malformed SSE data */
    }
  });

  return () => es.close();
}

/** Dismiss on the project that emitted the notification (ids are per project). */
export async function dismissNotification(notification: AppNotification): Promise<void> {
  await projectApi(notification.project).dismissNotification({ params: { id: notification.id } });
}

export async function uploadFiles(project: string, worktreeId: string, files: File[]): Promise<FileUploadResult> {
  const form = new FormData();
  for (const file of files) {
    form.append("files", file);
  }
  const res = await fetch(
    `${projectApiBasePath(project)}${withWorktreeId(projectApiPaths.uploadWorktreeFiles, worktreeId)}`,
    {
      method: "POST",
      body: form,
    },
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data as FileUploadResult;
}
