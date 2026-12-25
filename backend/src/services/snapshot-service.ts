import type {
  CreatingWorktreeState,
  JiraIssueLink,
  PendingCreationSnapshot,
  PendingWorktreeCreationState,
  ProjectSnapshot,
  WorktreeSnapshot,
} from "../domain/model";
import { compareWorktreeOrder, type WorktreeOrderFields } from "../domain/policies";
import { agentStatusOf } from "../domain/agent-mode";
import type { RuntimeNotification } from "./notification-service";
import { clonePrEntry, ProjectRuntime } from "./project-runtime";

function formatElapsedSince(startedAt: string | null, now: () => Date): string {
  if (!startedAt) return "";
  const startedMs = Date.parse(startedAt);
  if (Number.isNaN(startedMs)) return "";

  const diffMs = Math.max(0, now().getTime() - startedMs);
  const diffMinutes = Math.floor(diffMs / 60_000);

  if (diffMinutes < 1) return "0m";
  if (diffMinutes < 60) return `${diffMinutes}m`;

  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h`;

  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}d`;
}

/** How a worktree's agent runs, and whether its chat waits for an approval or an answer. */
type FindAgentMode = (worktreeId: string) => Pick<WorktreeSnapshot, "agentMode" | "agentWaiting">;

/** The Jira ticket of a worktree, given its branch and the ticket it was created from. */
type FindJiraIssue = (branch: string, saved: JiraIssueLink | null) => WorktreeSnapshot["jiraIssue"];

function mapCreationSnapshot(creating: CreatingWorktreeState | null): WorktreeSnapshot["creation"] {
  return creating
    ? {
        phase: creating.phase,
      }
    : null;
}

function mapWorktreeSnapshot(
  state: ReturnType<ProjectRuntime["listWorktrees"]>[number],
  now: () => Date,
  creating: CreatingWorktreeState | null,
  isArchived: (path: string) => boolean,
  findLinearIssue?: (branch: string) => WorktreeSnapshot["linearIssue"],
  findJiraIssue?: FindJiraIssue,
  findAgentLabel?: (agentId: string | null) => string | null,
  findAgentMode?: FindAgentMode,
): WorktreeSnapshot {
  const agentMode = findAgentMode?.(state.worktreeId) ?? { agentMode: null, agentWaiting: false };
  return {
    id: creating?.worktreeId ?? state.worktreeId,
    managed: state.managed,
    branch: state.branch,
    label: state.label,
    ...(state.baseBranch ? { baseBranch: state.baseBranch } : {}),
    path: state.path,
    dir: state.path,
    archived: isArchived(state.path),
    profile: state.profile,
    agentName: state.agentName,
    agentLabel: findAgentLabel ? findAgentLabel(state.agentName) : state.agentName,
    agentTerminalStale: state.agentTerminalStale,
    mux: state.session.exists,
    dirty: state.git.dirty,
    unpushed: state.git.aheadCount > 0,
    paneCount: state.session.paneCount,
    status: creating ? "creating" : agentStatusOf(state.agent.lifecycle, agentMode.agentMode),
    elapsed: formatElapsedSince(state.agent.lastStartedAt, now),
    services: state.services.map((service) => ({ ...service })),
    prs: state.prs.map((pr) => clonePrEntry(pr)),
    linearIssue: findLinearIssue ? findLinearIssue(state.branch) : null,
    jiraIssue: findJiraIssue ? findJiraIssue(state.branch, state.jiraIssue) : null,
    creation: mapCreationSnapshot(creating),
    tabs: state.tabs.map((tab) => ({ ...tab })),
    activeTabId: state.activeTabId,
    ...agentMode,
  };
}

function mapCreatingWorktreeSnapshot(
  creating: CreatingWorktreeState,
  isArchived: (path: string) => boolean,
  findLinearIssue?: (branch: string) => WorktreeSnapshot["linearIssue"],
  findJiraIssue?: FindJiraIssue,
  findAgentLabel?: (agentId: string | null) => string | null,
): WorktreeSnapshot {
  return {
    id: creating.worktreeId,
    managed: false,
    branch: creating.branch,
    label: null,
    ...(creating.baseBranch ? { baseBranch: creating.baseBranch } : {}),
    path: creating.path,
    dir: creating.path,
    archived: isArchived(creating.path),
    profile: creating.profile,
    agentName: creating.agentName,
    agentLabel: findAgentLabel ? findAgentLabel(creating.agentName) : creating.agentName,
    agentTerminalStale: false,
    mux: false,
    dirty: false,
    unpushed: false,
    paneCount: 0,
    status: "creating",
    elapsed: "",
    services: [],
    prs: [],
    linearIssue: findLinearIssue ? findLinearIssue(creating.branch) : null,
    jiraIssue: findJiraIssue ? findJiraIssue(creating.branch, null) : null,
    creation: mapCreationSnapshot(creating),
    tabs: [],
    activeTabId: null,
    agentMode: null,
    agentWaiting: false,
  };
}

function orderFieldsOf(worktree: WorktreeSnapshot, createdAt: string | null): WorktreeOrderFields {
  return {
    branch: worktree.branch,
    creating: worktree.creation !== null,
    // A chat worktree is open without a window.
    open: worktree.mux || worktree.agentMode === "chat",
    createdAt,
  };
}

interface BuildWorktreeSnapshotsInput {
  runtime: ProjectRuntime;
  creatingWorktrees?: CreatingWorktreeState[];
  isArchived?: (path: string) => boolean;
  findLinearIssue?: (branch: string) => WorktreeSnapshot["linearIssue"];
  findJiraIssue?: FindJiraIssue;
  findAgentLabel?: (agentId: string | null) => string | null;
  findAgentMode?: FindAgentMode;
  now?: () => Date;
}

export function buildWorktreeSnapshots(input: BuildWorktreeSnapshotsInput): WorktreeSnapshot[] {
  const now = input.now ?? (() => new Date());
  const isArchived = input.isArchived ?? (() => false);
  const creatingWorktrees = input.creatingWorktrees ?? [];
  const runtimeWorktrees = input.runtime.listWorktrees();
  const runtimeIds = new Set(runtimeWorktrees.map((state) => state.worktreeId));
  const creatingById = new Map(creatingWorktrees.map((worktree) => [worktree.worktreeId, worktree]));
  // Path fallback, only for creations not yet listed under their id: between
  // `git worktree add` and the meta write, a reconcile lists the new worktree
  // under its unmanaged id.
  const creatingByPath = new Map(
    creatingWorktrees
      .filter((worktree) => !runtimeIds.has(worktree.worktreeId))
      .map((worktree) => [worktree.path, worktree]),
  );
  const mergedCreatingIds = new Set<string>();
  const worktrees = runtimeWorktrees.map((state) => {
    const creating = creatingById.get(state.worktreeId) ?? creatingByPath.get(state.path) ?? null;
    if (creating) mergedCreatingIds.add(creating.worktreeId);
    return mapWorktreeSnapshot(
      state,
      now,
      creating,
      isArchived,
      input.findLinearIssue,
      input.findJiraIssue,
      input.findAgentLabel,
      input.findAgentMode,
    );
  });

  for (const creating of creatingWorktrees) {
    if (!mergedCreatingIds.has(creating.worktreeId)) {
      worktrees.push(
        mapCreatingWorktreeSnapshot(
          creating,
          isArchived,
          input.findLinearIssue,
          input.findJiraIssue,
          input.findAgentLabel,
        ),
      );
    }
  }

  const createdAtByPath = new Map(runtimeWorktrees.map((state) => [state.path, state.createdAt]));
  const orderFields = (worktree: WorktreeSnapshot): WorktreeOrderFields =>
    orderFieldsOf(worktree, createdAtByPath.get(worktree.path) ?? null);
  worktrees.sort((left, right) => compareWorktreeOrder(orderFields(left), orderFields(right)));

  return worktrees;
}

function mapPendingCreationSnapshot(
  pending: PendingWorktreeCreationState,
  findAgentLabel?: (agentId: string | null) => string | null,
): PendingCreationSnapshot {
  return {
    id: pending.worktreeId,
    profile: pending.profile,
    agentName: pending.agentName,
    agentLabel: findAgentLabel ? findAgentLabel(pending.agentName) : pending.agentName,
    phase: pending.phase,
  };
}

export function buildProjectSnapshot(
  input: BuildWorktreeSnapshotsInput & {
    projectName: string;
    mainBranch: string;
    notifications: RuntimeNotification[];
    pendingCreations?: PendingWorktreeCreationState[];
  },
): ProjectSnapshot {
  return {
    project: {
      name: input.projectName,
      mainBranch: input.mainBranch,
    },
    worktrees: buildWorktreeSnapshots(input),
    pendingCreations: (input.pendingCreations ?? []).map((pending) =>
      mapPendingCreationSnapshot(pending, input.findAgentLabel),
    ),
    notifications: input.notifications.map((notification) => ({ ...notification })),
  };
}
