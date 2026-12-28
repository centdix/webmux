import { resolve } from "node:path";
import type { AgentMode } from "@webmux/api-contract";
import type { GitGateway } from "../adapters/git";
import type { PortProbe } from "../adapters/port-probe";
import {
  buildProjectSessionName,
  buildWorktreeParkingWindowName,
  buildWorktreeWindowName,
  WM_WINDOW_ROLE_OPTION,
  WM_WORKTREE_ID_OPTION,
  type TmuxGateway,
  type TmuxWindowRole,
  type TmuxWindowSummary,
} from "../adapters/tmux";
import { readWorktreeMeta, readWorktreePrs } from "../adapters/fs";
import type { AgentId } from "../domain/config";
import type { JiraIssueLink, PrEntry, ServiceRuntimeState, WorktreeTab } from "../domain/model";
import { mapWithConcurrency } from "../lib/async";
import type { RegisteredPort } from "./port-registration-service";
import { ProjectRuntime } from "./project-runtime";
import { findWindow, labelWorktreeBranch, resolveWorktreeId } from "./worktree-identity";

async function buildServiceStates(
  deps: Pick<ReconciliationServiceDependencies, "portProbe" | "portRegistrations">,
  repoRoot: string,
  worktreeId: string,
): Promise<ServiceRuntimeState[]> {
  const registered = await Promise.all(
    deps.portRegistrations.list(repoRoot, worktreeId).map(async (entry) => ({
      name: entry.label,
      port: entry.port,
      running: await deps.portProbe.isListening(entry.port),
      // No server-side URL: the dashboard links to its own hostname, which also works remotely.
      url: null,
    })),
  );
  return registered.filter((service) => service.running);
}

export interface ReconciliationServiceDependencies {
  git: GitGateway;
  tmux: TmuxGateway;
  portProbe: PortProbe;
  runtime: ProjectRuntime;
  /** Agent-registered ports (`webmux port`); only the running ones are surfaced. */
  portRegistrations: { list(projectDir: string, worktreeId: string): RegisteredPort[] };
  /** Called after each forced pass, once the runtime holds what its caller changed. */
  onChanged?: () => void;
}

export interface ReconciliationServiceOptions {
  freshnessMs?: number;
  now?: () => number;
  concurrency?: number;
}

export interface ReconcileOptions {
  /** Run a pass that starts after this call, so it sees whatever the caller just changed. */
  force?: boolean;
  /** Overrides the service's default freshness window for this call. */
  freshnessMs?: number;
}

interface ReconciledWorktreeState {
  worktreeId: string;
  managed: boolean;
  branch: string;
  label: string | null;
  baseBranch: string | null;
  path: string;
  profile: string | null;
  agentName: AgentId | null;
  agentTerminalStale: boolean;
  runtime: "host" | "docker";
  tabs: WorktreeTab[];
  activeTabId: string | null;
  agentMode: AgentMode;
  jiraIssue: JiraIssueLink | null;
  createdAt: string | null;
  git: {
    dirty: boolean;
    aheadCount: number;
    currentCommit: string | null;
  };
  session: {
    exists: boolean;
    sessionName: string | null;
    paneCount: number;
  };
  /** Live windows owned by this worktree, used by the heal pass to realign drifted names. */
  windows: {
    main: TmuxWindowSummary | null;
    parking: TmuxWindowSummary | null;
  };
  services: ServiceRuntimeState[];
  prs: PrEntry[];
}

export class ReconciliationService {
  private readonly freshnessMs: number;
  private readonly now: () => number;
  private readonly concurrency: number;
  private inFlight: Promise<void> | null = null;
  /** The forced pass waiting for the one in flight, shared by every forced call made meanwhile. */
  private queued: Promise<void> | null = null;
  private lastReconciledAt = 0;

  constructor(
    private readonly deps: ReconciliationServiceDependencies,
    options: ReconciliationServiceOptions = {},
  ) {
    this.freshnessMs = options.freshnessMs ?? 500;
    this.now = options.now ?? Date.now;
    this.concurrency = options.concurrency ?? 4;
  }

  async reconcile(repoRoot: string, options: ReconcileOptions = {}): Promise<void> {
    if (this.inFlight) {
      if (!options.force) return await this.inFlight;
      this.queued ??= this.inFlight
        .catch(() => {})
        .then(() => {
          this.queued = null;
          return this.reconcile(repoRoot, { force: true });
        });
      return await this.queued;
    }

    if (!options.force && this.now() - this.lastReconciledAt < (options.freshnessMs ?? this.freshnessMs)) {
      return;
    }

    const normalizedRepoRoot = resolve(repoRoot);
    const reconcilePromise = this.runReconcile(normalizedRepoRoot).then(() => {
      this.lastReconciledAt = this.now();
      if (options.force) this.deps.onChanged?.();
    });
    this.inFlight = reconcilePromise.finally(() => {
      this.inFlight = null;
    });
    return await this.inFlight;
  }

  private async runReconcile(normalizedRepoRoot: string): Promise<void> {
    const worktrees = await this.deps.git.listLiveWorktrees(normalizedRepoRoot);
    const sessionName = buildProjectSessionName(normalizedRepoRoot);

    let windows: TmuxWindowSummary[] = [];
    try {
      windows = await this.deps.tmux.listWindows();
    } catch {
      windows = [];
    }

    const seenWorktreeIds = new Set<string>();

    const candidateEntries = worktrees.filter((entry) => !entry.bare && resolve(entry.path) !== normalizedRepoRoot);
    const reconciledStates = await mapWithConcurrency(candidateEntries, this.concurrency, async (entry) => {
      const gitDir = await this.deps.git.resolveWorktreeGitDir(entry.path);
      const meta = await readWorktreeMeta(gitDir);
      const branch = labelWorktreeBranch(entry, meta?.branch ?? null);
      const worktreeId = resolveWorktreeId(meta, entry.path);
      const gitStatus = await this.deps.git.readWorktreeStatus(entry.path);
      const window = findWindow(windows, sessionName, worktreeId, branch);
      const parkingWindow = findWindow(windows, sessionName, worktreeId, branch, "parking");

      return {
        worktreeId,
        managed: meta !== null,
        branch,
        label: meta?.label ?? null,
        baseBranch: meta?.baseBranch ?? null,
        path: entry.path,
        profile: meta?.profile ?? null,
        agentName: meta?.agent ?? null,
        agentTerminalStale: meta?.agentTerminalStale === true,
        runtime: meta?.runtime ?? "host",
        tabs: meta?.tabs ?? [],
        activeTabId: meta?.activeTabId ?? null,
        agentMode: meta?.agentMode ?? "terminal",
        jiraIssue: meta?.jiraIssue ?? null,
        createdAt: meta?.createdAt ?? null,
        git: {
          dirty: gitStatus.dirty,
          aheadCount: gitStatus.aheadCount,
          currentCommit: gitStatus.currentCommit,
        },
        session: {
          exists: window !== null,
          sessionName: window?.sessionName ?? null,
          paneCount: window?.paneCount ?? 0,
        },
        windows: {
          main: window,
          parking: parkingWindow,
        },
        services: meta ? await buildServiceStates(this.deps, normalizedRepoRoot, meta.worktreeId) : [],
        prs: await readWorktreePrs(gitDir),
      } satisfies ReconciledWorktreeState;
    });

    await this.healWindows(sessionName, reconciledStates, windows);

    for (const state of reconciledStates) {
      seenWorktreeIds.add(state.worktreeId);

      this.deps.runtime.upsertWorktree({
        worktreeId: state.worktreeId,
        managed: state.managed,
        branch: state.branch,
        label: state.label,
        baseBranch: state.baseBranch,
        path: state.path,
        profile: state.profile,
        agentName: state.agentName,
        agentTerminalStale: state.agentTerminalStale,
        runtime: state.runtime,
        tabs: state.tabs,
        activeTabId: state.activeTabId,
        agentMode: state.agentMode,
        jiraIssue: state.jiraIssue,
        createdAt: state.createdAt,
      });

      this.deps.runtime.setGitState(state.worktreeId, {
        exists: true,
        branch: state.branch,
        dirty: state.git.dirty,
        aheadCount: state.git.aheadCount,
        currentCommit: state.git.currentCommit,
      });

      this.deps.runtime.setSessionState(state.worktreeId, {
        exists: state.session.exists,
        sessionName: state.session.sessionName,
        paneCount: state.session.paneCount,
      });

      this.deps.runtime.setServices(state.worktreeId, state.services);
      this.deps.runtime.setPrs(state.worktreeId, state.prs);
    }

    for (const state of this.deps.runtime.listWorktrees()) {
      if (!seenWorktreeIds.has(state.worktreeId)) {
        this.deps.runtime.removeWorktree(state.worktreeId);
      }
    }
  }

  /** Realign live windows with the worktree's current branch.
   *
   *  Window names encode the branch (`wm-<branch>`), but a `git checkout -b` inside a worktree
   *  changes the branch under a running window. Without this, the window no longer matches the
   *  name every other lookup computes, so the worktree reads as closed and reopening it spawns a
   *  duplicate window. Identity comes from the id anchor, so here we simply rename the window back
   *  into agreement with the branch — restoring the `wm-<live-branch>` invariant the rest of the
   *  system relies on. Runs sequentially: renames and collision kills mutate shared window names.
   */
  private async healWindows(
    sessionName: string,
    states: ReconciledWorktreeState[],
    windows: TmuxWindowSummary[],
  ): Promise<void> {
    const liveWorktreeIds = new Set(states.map((state) => state.worktreeId));

    for (const state of states) {
      await this.healWindow(sessionName, state, state.windows.main, "main", liveWorktreeIds, windows);
      await this.healWindow(sessionName, state, state.windows.parking, "parking", liveWorktreeIds, windows);
    }
  }

  private async healWindow(
    sessionName: string,
    state: ReconciledWorktreeState,
    window: TmuxWindowSummary | null,
    role: TmuxWindowRole,
    liveWorktreeIds: Set<string>,
    windows: TmuxWindowSummary[],
  ): Promise<void> {
    if (!window) return;

    // Backfill the anchor onto windows that predate it, so they survive the next branch rename.
    if (window.worktreeId === null) {
      await this.deps.tmux.setWindowOption(sessionName, window.windowName, WM_WORKTREE_ID_OPTION, state.worktreeId);
      await this.deps.tmux.setWindowOption(sessionName, window.windowName, WM_WINDOW_ROLE_OPTION, role);
      window.worktreeId = state.worktreeId;
      window.role = role;
    }

    const expectedName =
      role === "parking" ? buildWorktreeParkingWindowName(state.branch) : buildWorktreeWindowName(state.branch);
    if (window.windowName === expectedName) return;

    const squatter = windows.find(
      (other) => other !== window && other.sessionName === sessionName && other.windowName === expectedName,
    );
    if (squatter) {
      // Git forbids two worktrees on one branch, so a live worktree can never legitimately hold
      // this name. Anything else squatting on it is a leftover from an earlier rename — reap it.
      // If some live worktree somehow does own it, leave both alone rather than duplicate names.
      if (squatter.worktreeId !== null && liveWorktreeIds.has(squatter.worktreeId)) return;
      await this.deps.tmux.killWindow(sessionName, expectedName);
      windows.splice(windows.indexOf(squatter), 1);
    }

    await this.deps.tmux.renameWindow(sessionName, window.windowName, expectedName);
    window.windowName = expectedName;
  }
}
