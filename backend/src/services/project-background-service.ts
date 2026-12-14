import { readWorktreePrs } from "../adapters/fs";
import { buildProjectSessionName } from "../adapters/tmux";
import { isIsolatedDev } from "../adapters/webmux-paths";
import { log } from "../lib/log";
import { createMonitorToggle } from "../lib/monitor-toggle";
import type { TmuxTarget } from "@webmux/api-contract";
import type { ProjectContext } from "../project-context";
import { runAutoRemove, type AutoRemoveDependencies } from "./auto-remove-service";
import { startAutoPullMonitor } from "./auto-pull-service";
import { FOCUSED_PR_SYNC_INTERVAL_MS } from "./dashboard-activity";
import {
  createLinearAutoCreateToggle,
  resolveLinearAutoCreatePollIntervalMs,
  startLinearAutoCreateMonitor,
  type LinearAutoCreateLifecycleService,
} from "./linear-auto-create-service";
import { buildSeedFromLinear, defaultSeedFromLinearDeps } from "./linear-seed-service";
import { buildLinearPickupMarkdown, createIssueComment } from "./linear-service";
import { startOneshotWatcher } from "./oneshot-watcher-service";
import { fetchBranchPrStates, startAutoRemoveMonitor, startPrMonitor, syncPrStatus } from "./pr-service";
import {
  readOpenSessionsSnapshot,
  restoreOpenSessions,
  startSessionSnapshotMonitor,
  startSessionsWithRestore,
} from "./session-restore-service";

/** A project's light-tier background loops and the runtime toggles that gate
 *  them (Linear auto-create, auto-remove on merge). */
/** Members are closures, safe to pass around detached. */
export interface ProjectBackgroundService {
  start: () => void;
  stop: () => void;
  isLinearAutoCreateEnabled: () => boolean;
  /** Enabling resets the failed-issue state and starts the Linear monitor; disabling stops it. */
  setLinearAutoCreateEnabled: (enabled: boolean) => void;
  isAutoRemoveOnMergeEnabled: () => boolean;
  /** Enabling starts the auto-remove sweep; disabling stops it. */
  setAutoRemoveOnMergeEnabled: (enabled: boolean) => void;
}

/** What the background loops need from a project, plus the two context-bound
 *  helpers they call. */
export type ProjectBackgroundDeps = Pick<
  ProjectContext,
  | "prefix"
  | "projectDir"
  | "config"
  | "git"
  | "tmux"
  | "lifecycleService"
  | "projectRuntime"
  | "reconciliationService"
  | "runtimeNotifications"
  | "busyGuards"
  | "prSyncState"
  | "dashboardActivity"
  | "linearClaimedIssues"
> & {
  listWorktreeGitDirs: () => Promise<Map<string, string>>;
  /** Open a worktree, 409 while it is busy. */
  openWorktree: (worktreeId: string, branch: string) => Promise<TmuxTarget>;
};

/** Create a worktree in oneshot mode for the given Linear issue and arm the
 *  server-side watcher to close the session when done. Returns the resolved
 *  working branch — the seed may pick `pr.branch ?? issue.branchName`, so the
 *  caller (e.g. the pickup-comment poster) must use this value, not `issue.branchName`. */
async function runOneshotForIssue(
  lifecycleService: LinearAutoCreateLifecycleService,
  issueId: string,
): Promise<{ branch: string }> {
  const seed = await buildSeedFromLinear({ issueId }, defaultSeedFromLinearDeps);
  if (!seed.ok) {
    throw new Error(`Linear seed failed for ${issueId}: ${seed.error}`);
  }

  const branch = seed.data.branch;
  if (!branch) {
    throw new Error(`Linear seed for ${issueId} did not resolve to a branch`);
  }
  const mode = seed.data.source !== "none" ? "existing" : "new";
  const prompt = seed.data.conversationMarkdown.trim();

  await lifecycleService.createWorktree({
    mode,
    branch,
    ...(prompt ? { prompt } : {}),
    source: "oneshot",
    oneshot: { autoCloseOnDone: true },
  });
  return { branch };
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

export function createProjectBackgroundService(deps: ProjectBackgroundDeps): ProjectBackgroundService {
  const {
    config,
    git,
    tmux,
    lifecycleService,
    projectRuntime,
    reconciliationService,
    prSyncState,
    projectDir,
    listWorktreeGitDirs,
  } = deps;
  const { linkedRepos } = config.integrations.github;
  /** Null while stopped. The Linear and auto-remove monitors follow their own toggles, so they are not in this list. */
  let stopLoops: Array<() => void> | null = null;
  const linearAutoCreateState = {
    claimedIssues: deps.linearClaimedIssues,
    failedIssueIds: new Set<string>(),
    projectRoot: projectDir,
  };
  const linearAutoCreate = createLinearAutoCreateToggle({
    enabled: config.integrations.linear.autoCreateWorktrees,
    state: linearAutoCreateState,
    startMonitor: () => {
      const watchTeamKeys = config.integrations.linear.watchTeams;
      return startLinearAutoCreateMonitor(
        {
          lifecycleService,
          git,
          ...linearAutoCreateState,
          runOneshotForIssue: (issueId) => runOneshotForIssue(lifecycleService, issueId),
          onOneshotPickedUp: postLinearOneshotPickupComment,
          ...(watchTeamKeys && watchTeamKeys.length > 0 ? { watchTeamKeys } : {}),
        },
        { pollIntervalMs: resolveLinearAutoCreatePollIntervalMs(Bun.env.LINEAR_AUTO_CREATE_POLL_INTERVAL_MS) },
      );
    },
  });
  const autoRemoveDeps: AutoRemoveDependencies = {
    lifecycleService,
    git,
    projectRoot: projectDir,
    notifications: deps.runtimeNotifications,
    guards: deps.busyGuards,
    getBranchPrStates: () => fetchBranchPrStates(linkedRepos, projectDir, prSyncState),
  };
  // Auto-remove is headless maintenance: it must run even when the dashboard is
  // closed, so it gets its own ungated sweep instead of riding the display sync.
  const autoRemove = createMonitorToggle(config.integrations.github.autoRemoveOnMerge, () =>
    startAutoRemoveMonitor(() => runAutoRemove(autoRemoveDeps)),
  );

  function startSessionRestore(): () => void {
    return startSessionsWithRestore({
      restore: (isStopped) =>
        restoreOpenSessions({
          readSavedBranches: async () =>
            (await readOpenSessionsSnapshot(await git.resolveWorktreeGitDir(projectDir))).branches,
          tmux,
          sessionName: buildProjectSessionName(projectDir),
          reconcile: () => reconciliationService.reconcile(projectDir, { force: true }),
          findWorktree: (branch) => {
            const state = projectRuntime.getWorktreeByBranch(branch);
            return state ? { worktreeId: state.worktreeId } : null;
          },
          openWorktree: deps.openWorktree,
          isStopped,
        }),
      startSnapshotMonitor: (allowEmpty) =>
        startSessionSnapshotMonitor({ git, tmux, projectRoot: projectDir, allowEmpty }),
      label: projectDir,
    });
  }

  // Light-tier loops run for every known project (PR/CI poll, Linear
  // auto-create, oneshot watcher, auto-pull). Heavy work is on-demand:
  // reconciliation runs when a project is read (idle projects in the hub's
  // cross-project listing only on a 30 s staleness window, see
  // `hubReconcileOptions`) and terminals attach only when a client opens one.
  function start(): void {
    if (stopLoops) return;
    const loops = [
      // Display sync (PR/CI status shown in the dashboard) is gated on dashboard
      // activity -- fast for the project being viewed, slow for the others,
      // off with no dashboard. It ticks at the fast interval; the gate skips.
      startPrMonitor(
        listWorktreeGitDirs,
        linkedRepos,
        projectDir,
        prSyncState,
        FOCUSED_PR_SYNC_INTERVAL_MS,
        deps.dashboardActivity.prSyncGate(deps.prefix),
      ),
    ];
    autoRemove.resume();
    linearAutoCreate.resume();
    loops.push(
      startOneshotWatcher({
        projectRuntime,
        lifecycleService,
        tmux,
        sessionName: buildProjectSessionName(projectDir),
        reconcile: () => reconciliationService.reconcile(projectDir),
        refreshPrs: async (worktree) => {
          await syncPrStatus(listWorktreeGitDirs, linkedRepos, projectDir, prSyncState);
          const prs = await readWorktreePrs(await git.resolveWorktreeGitDir(worktree.path));
          if (projectRuntime.getWorktree(worktree.worktreeId)) projectRuntime.setPrs(worktree.worktreeId, prs);
          return prs;
        },
      }),
    );
    const { autoPull, mainBranch } = config.workspace;
    if (autoPull.enabled) {
      loops.push(startAutoPullMonitor({ git, projectRoot: projectDir, mainBranch }, autoPull.intervalSeconds * 1000));
    }
    // An isolated dev server shares the repo's saved sessions but runs its own tmux
    // socket: restoring there would launch a second agent in every live worktree,
    // and saving there would overwrite the real server's snapshot.
    if (!isIsolatedDev()) {
      loops.push(startSessionRestore());
    }
    stopLoops = loops;
  }

  function stop(): void {
    for (const stopLoop of stopLoops ?? []) stopLoop();
    stopLoops = null;
    autoRemove.stop();
    // stop runs when the project is removed: free its claims for others.
    linearAutoCreate.stop();
  }

  return {
    start,
    stop,
    isLinearAutoCreateEnabled: linearAutoCreate.isEnabled,
    setLinearAutoCreateEnabled: linearAutoCreate.setEnabled,
    isAutoRemoveOnMergeEnabled: autoRemove.isEnabled,
    setAutoRemoveOnMergeEnabled: autoRemove.setEnabled,
  };
}
