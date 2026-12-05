import { readWorktreePrs } from "../adapters/fs";
import { buildProjectSessionName } from "../adapters/tmux";
import { isIsolatedDev } from "../adapters/webmux-paths";
import { log } from "../lib/log";
import { getWorktreeGitDirs, openGuardedWorktree, type ProjectContext } from "../project-context";
import { runAutoRemove, type AutoRemoveDependencies } from "./auto-remove-service";
import { startAutoPullMonitor } from "./auto-pull-service";
import { FOCUSED_PR_SYNC_INTERVAL_MS } from "./dashboard-activity";
import {
  LINEAR_AUTO_CREATE_POLL_INTERVAL_MS,
  releaseLinearIssueClaims,
  resetLinearAutoCreateState,
  startLinearAutoCreateMonitor,
} from "./linear-auto-create-service";
import { buildSeedFromLinear, defaultSeedFromLinearDeps } from "./linear-seed-service";
import { buildLinearPickupMarkdown, createIssueComment } from "./linear-service";
import { startOneshotWatcher } from "./oneshot-watcher-service";
import { fetchBranchPrStates, startAutoRemoveMonitor, startPrMonitor, syncPrStatus } from "./pr-service";
import {
  readOpenSessionsSnapshot,
  restoreOpenSessions,
  type RestoreSessionsResult,
  startSessionSnapshotMonitor,
  startSessionsWithRestore,
} from "./session-restore-service";

/** A project's light-tier background loops and the runtime toggles that gate
 *  them (Linear auto-create, auto-remove on merge). */
export interface ProjectBackgroundService {
  start(): void;
  stop(): void;
  isLinearAutoCreateEnabled(): boolean;
  /** Enabling resets the failed-issue state and starts the Linear monitor; disabling stops it. */
  setLinearAutoCreateEnabled(enabled: boolean): void;
  isAutoRemoveOnMergeEnabled(): boolean;
  setAutoRemoveOnMergeEnabled(enabled: boolean): void;
}

export function createProjectBackgroundService(ctx: ProjectContext): ProjectBackgroundService {
  const { config, git, tmux, lifecycleService, projectRuntime, reconciliationService, prSyncState } = ctx;
  const PROJECT_DIR = ctx.projectDir;
  let linearAutoCreateEnabled = config.integrations.linear.autoCreateWorktrees;
  let stopLinearAutoCreate: (() => void) | null = null;
  const linearAutoCreateState = {
    claimedIssues: ctx.linearClaimedIssues,
    failedIssueIds: new Set<string>(),
    projectRoot: PROJECT_DIR,
  };
  let autoRemoveOnMergeEnabled = config.integrations.github.autoRemoveOnMerge;
  let stopPrMonitor: (() => void) | null = null;
  let stopAutoRemoveMonitor: (() => void) | null = null;
  let stopOneshotWatcher: (() => void) | null = null;
  let stopAutoPullMonitor: (() => void) | null = null;
  let stopSessionSnapshot: (() => void) | null = null;
  const listWorktreeGitDirs = (): Promise<Map<string, string>> => getWorktreeGitDirs(ctx);

  /** Create a worktree in oneshot mode for the given Linear issue and arm the
   *  server-side watcher to close the session when done. Returns the resolved
   *  working branch — the seed may pick `pr.branch ?? issue.branchName`, so the
   *  caller (e.g. the pickup-comment poster) must use this value, not `issue.branchName`. */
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
    notifications: ctx.runtimeNotifications,
    guards: ctx.busyGuards,
    getBranchPrStates: () => fetchBranchPrStates(config.integrations.github.linkedRepos, PROJECT_DIR, prSyncState),
  };

  async function restoreSavedSessions(isStopped: () => boolean): Promise<RestoreSessionsResult> {
    return await restoreOpenSessions({
      readSavedBranches: async () =>
        (await readOpenSessionsSnapshot(await git.resolveWorktreeGitDir(PROJECT_DIR))).branches,
      tmux,
      sessionName: buildProjectSessionName(PROJECT_DIR),
      reconcile: () => reconciliationService.reconcile(PROJECT_DIR, { force: true }),
      findWorktree: (branch) => {
        const state = projectRuntime.getWorktreeByBranch(branch);
        return state ? { worktreeId: state.worktreeId } : null;
      },
      openWorktree: (worktreeId, branch) => openGuardedWorktree(ctx, worktreeId, branch),
      isStopped,
    });
  }

  // Light-tier loops run for every known project (PR/CI poll, Linear
  // auto-create, oneshot watcher, auto-pull). Heavy work is on-demand:
  // reconciliation runs when a project is read (idle projects in the hub's
  // cross-project listing only on a 30 s staleness window, see
  // `hubReconcileOptions`) and terminals attach only when a client opens one.
  function start(): void {
    // Display sync (PR/CI status shown in the dashboard) is gated on dashboard
    // activity -- fast for the project being viewed, slow for the others,
    // off with no dashboard. It ticks at the fast interval; the gate skips.
    stopPrMonitor = startPrMonitor(
      listWorktreeGitDirs,
      config.integrations.github.linkedRepos,
      PROJECT_DIR,
      prSyncState,
      FOCUSED_PR_SYNC_INTERVAL_MS,
      ctx.dashboardActivity.prSyncGate(ctx.prefix),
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
      refreshPrs: async (worktree) => {
        await syncPrStatus(listWorktreeGitDirs, config.integrations.github.linkedRepos, PROJECT_DIR, prSyncState);
        const prs = await readWorktreePrs(await git.resolveWorktreeGitDir(worktree.path));
        if (projectRuntime.getWorktree(worktree.worktreeId)) projectRuntime.setPrs(worktree.worktreeId, prs);
        return prs;
      },
    });
    if (config.workspace.autoPull.enabled) {
      stopAutoPullMonitor = startAutoPullMonitor(
        { git, projectRoot: PROJECT_DIR, mainBranch: config.workspace.mainBranch },
        config.workspace.autoPull.intervalSeconds * 1000,
      );
    }
    // An isolated dev server shares the repo's saved sessions but runs its own tmux
    // socket: restoring there would launch a second agent in every live worktree,
    // and saving there would overwrite the real server's snapshot.
    if (!isIsolatedDev()) {
      stopSessionSnapshot = startSessionsWithRestore({
        restore: restoreSavedSessions,
        startSnapshotMonitor: (allowEmpty) =>
          startSessionSnapshotMonitor({ git, tmux, projectRoot: PROJECT_DIR, allowEmpty }),
        label: PROJECT_DIR,
      });
    }
  }

  function stop(): void {
    stopPrMonitor?.();
    stopPrMonitor = null;
    stopAutoRemoveMonitor?.();
    stopAutoRemoveMonitor = null;
    stopLinearAutoCreateMonitor();
    // stop runs when the project is removed: free its claims for others.
    releaseLinearIssueClaims(ctx.linearClaimedIssues, PROJECT_DIR);
    stopOneshotWatcher?.();
    stopOneshotWatcher = null;
    stopAutoPullMonitor?.();
    stopAutoPullMonitor = null;
    stopSessionSnapshot?.();
    stopSessionSnapshot = null;
  }

  return {
    start,
    stop,
    isLinearAutoCreateEnabled: () => linearAutoCreateEnabled,
    setLinearAutoCreateEnabled: (enabled) => {
      linearAutoCreateEnabled = enabled;
      if (enabled) {
        resetLinearAutoCreateState(linearAutoCreateState);
        startLinearAutoCreate();
      } else {
        stopLinearAutoCreateMonitor();
      }
    },
    isAutoRemoveOnMergeEnabled: () => autoRemoveOnMergeEnabled,
    setAutoRemoveOnMergeEnabled: (enabled) => {
      autoRemoveOnMergeEnabled = enabled;
    },
  };
}
