import type { TmuxTarget } from "@webmux/api-contract";
import { basename, resolve } from "node:path";
import type { GitGateway, GitWorktreeEntry } from "../adapters/git";
import {
  buildProjectSessionName,
  buildWorktreeWindowName,
  type TmuxGateway,
  type TmuxWindowSummary,
} from "../adapters/tmux";
import { readOpenSessionsState, writeOpenSessionsState } from "../adapters/fs";
import { OPEN_SESSIONS_STATE_VERSION, type OpenSessionsState } from "../domain/model";
import { startSerializedInterval } from "../lib/async";
import { log } from "../lib/log";
import { WorktreeBusyError } from "./lifecycle-service";

/** The branch of a live worktree entry (mirrors the CLI/list convention of
 *  falling back to the directory name when git can't report a branch). */
function entryBranch(entry: Pick<GitWorktreeEntry, "path" | "branch">): string {
  return entry.branch ?? basename(entry.path);
}

/** Compute the set of worktree branches that currently have an open tmux window
 *  in the project session. Pure so it can be unit-tested without git/tmux. */
export function computeOpenBranches(input: {
  worktrees: Array<Pick<GitWorktreeEntry, "path" | "branch" | "bare">>;
  windows: TmuxWindowSummary[];
  sessionName: string;
  projectDir: string;
}): string[] {
  const resolvedProjectDir = resolve(input.projectDir);
  const openWindowNames = new Set(
    input.windows
      .filter((window) => window.sessionName === input.sessionName)
      .map((window) => window.windowName),
  );

  return input.worktrees
    .filter((entry) => !entry.bare && resolve(entry.path) !== resolvedProjectDir)
    .map((entry) => entryBranch(entry))
    .filter((branch) => openWindowNames.has(buildWorktreeWindowName(branch)))
    .sort((left, right) => left.localeCompare(right));
}

export function buildOpenSessionsState(branches: string[], savedAt: Date): OpenSessionsState {
  return {
    schemaVersion: OPEN_SESSIONS_STATE_VERSION,
    savedAt: savedAt.toISOString(),
    branches,
  };
}

export const DEFAULT_SESSION_SNAPSHOT_INTERVAL_MS = 30_000;

export interface SessionSnapshotDependencies {
  git: Pick<GitGateway, "listLiveWorktrees" | "resolveWorktreeGitDir">;
  tmux: Pick<TmuxGateway, "listWindows">;
  projectRoot: string;
  now?: () => Date;
  writeState?: (gitDir: string, state: OpenSessionsState) => Promise<void>;
}

/** Persist the currently-open worktree sessions, re-opened when the project next starts.
 *
 *  Returns the branches written, or null when nothing was written.
 *
 *  An empty open set never overwrites the snapshot: if every session is closed
 *  (e.g. tmux died), writing an empty list would clobber the very data the
 *  restore needs. Keeping the last non-empty snapshot re-opens your last working set. */
export async function saveOpenSessionsSnapshot(
  deps: SessionSnapshotDependencies,
): Promise<string[] | null> {
  const projectRoot = resolve(deps.projectRoot);
  const sessionName = buildProjectSessionName(projectRoot);

  let windows: TmuxWindowSummary[] = [];
  try {
    windows = await deps.tmux.listWindows();
  } catch {
    windows = [];
  }

  const worktrees = await deps.git.listLiveWorktrees(projectRoot);
  const branches = computeOpenBranches({ worktrees, windows, sessionName, projectDir: projectRoot });
  if (branches.length === 0) return null;

  const now = deps.now ?? ((): Date => new Date());
  const writeState = deps.writeState ?? writeOpenSessionsState;
  const gitDir = await deps.git.resolveWorktreeGitDir(projectRoot);
  await writeState(gitDir, buildOpenSessionsState(branches, now()));
  return branches;
}

/** Start periodically saving the open worktree sessions. Returns a cleanup
 *  function that stops the monitor. */
export function startSessionSnapshotMonitor(
  deps: SessionSnapshotDependencies,
  intervalMs: number = DEFAULT_SESSION_SNAPSHOT_INTERVAL_MS,
): () => void {
  log.info(`[session-snapshot] monitor started (interval: ${intervalMs}ms)`);

  const run = async (): Promise<void> => {
    try {
      const branches = await saveOpenSessionsSnapshot(deps);
      if (branches) {
        log.debug(`[session-snapshot] saved ${branches.length} open session(s): ${branches.join(", ")}`);
      }
    } catch (error) {
      log.warn(`[session-snapshot] save failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return startSerializedInterval(run, intervalMs);
}

/** Read the saved open-sessions snapshot for a project. */
export async function readOpenSessionsSnapshot(gitDir: string): Promise<OpenSessionsState> {
  return await readOpenSessionsState(gitDir);
}

export interface RestoreSessionsResult {
  restored: Array<{ branch: string; tmux: TmuxTarget }>;
  skipped: Array<{ branch: string; reason: string }>;
  failed: Array<{ branch: string; error: string }>;
}

export interface RestoreSessionsDependencies {
  /** Branches open when sessions were last saved. */
  readSavedBranches: () => Promise<string[]>;
  /** The live worktree on `branch`, or null when it no longer exists. */
  findWorktree: (branch: string) => { worktreeId: string; open: boolean } | null;
  /** Opens the worktree and returns where its window is. */
  openWorktree: (worktreeId: string, branch: string) => Promise<TmuxTarget>;
}

/** Re-open every saved session that is closed, one at a time; a failure doesn't stop the others. */
export async function restoreOpenSessions(
  deps: RestoreSessionsDependencies,
): Promise<RestoreSessionsResult> {
  const result: RestoreSessionsResult = { restored: [], skipped: [], failed: [] };
  for (const branch of await deps.readSavedBranches()) {
    const worktree = deps.findWorktree(branch);
    if (!worktree) {
      result.skipped.push({ branch, reason: "worktree no longer exists" });
      continue;
    }
    if (worktree.open) {
      result.skipped.push({ branch, reason: "already open" });
      continue;
    }
    try {
      result.restored.push({ branch, tmux: await deps.openWorktree(worktree.worktreeId, branch) });
    } catch (error) {
      if (error instanceof WorktreeBusyError) result.skipped.push({ branch, reason: "busy" });
      else result.failed.push({ branch, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

export interface StartupRestoreDependencies {
  /** Re-opens the saved sessions of the project. */
  restore: () => Promise<RestoreSessionsResult>;
  /** Starts the snapshot saver and returns its stop function. */
  startSnapshotMonitor: () => () => void;
  /** Names the project in the logs. */
  label: string;
}

/** Restore the saved sessions in the background, then start the snapshot saver.
 *
 *  The saver only starts once the restore has settled: a save while sessions are
 *  still being re-opened would replace the snapshot with a partial set. Returns a
 *  stop function; stopping before the restore settles keeps the saver from starting. */
export function startSessionsWithRestore(deps: StartupRestoreDependencies): () => void {
  let stopped = false;
  let stopMonitor: (() => void) | null = null;

  void deps.restore()
    .then((result) => {
      log.info(`[sessions:restore] project=${deps.label} restored=${result.restored.length} skipped=${result.skipped.length} failed=${result.failed.length}`);
      for (const { branch, error } of result.failed) {
        log.warn(`[sessions:restore] project=${deps.label} branch=${branch} failed: ${error}`);
      }
    })
    .catch((error: unknown) => {
      log.error(`[sessions:restore] project=${deps.label} failed: ${error instanceof Error ? error.message : String(error)}`);
    })
    .finally(() => {
      if (!stopped) stopMonitor = deps.startSnapshotMonitor();
    });

  return (): void => {
    stopped = true;
    stopMonitor?.();
    stopMonitor = null;
  };
}
