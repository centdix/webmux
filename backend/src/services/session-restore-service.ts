import type { TmuxTarget } from "@webmux/api-contract";
import { basename, resolve } from "node:path";
import type { GitGateway, GitWorktreeEntry } from "../adapters/git";
import {
  buildProjectSessionName,
  buildWorktreeWindowName,
  isTmuxNoServerError,
  type TmuxGateway,
  type TmuxWindowSummary,
} from "../adapters/tmux";
import { readOpenSessionsState, writeOpenSessionsState } from "../adapters/fs";
import { OPEN_SESSIONS_STATE_VERSION, type OpenSessionsState } from "../domain/model";
import { startSerializedInterval } from "../lib/async";
import { log } from "../lib/log";
import { WorktreeBusyError } from "./lifecycle-service";
import { findWindow } from "./worktree-identity";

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
    input.windows.filter((window) => window.sessionName === input.sessionName).map((window) => window.windowName),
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

export function sessionWindowSignature(windows: TmuxWindowSummary[], sessionName: string): string {
  return windows
    .filter((window) => window.sessionName === sessionName)
    .map((window) => window.windowName)
    .sort()
    .join("\n");
}

export const DEFAULT_SESSION_SNAPSHOT_INTERVAL_MS = 30_000;
const SESSION_SNAPSHOT_REFRESH_MS = 300_000;

export interface SessionSnapshotDependencies {
  git: Pick<GitGateway, "listLiveWorktrees" | "resolveWorktreeGitDir">;
  /** Every tmux window, listed once for all projects. */
  windows: TmuxWindowSummary[];
  projectRoot: string;
  now?: () => Date;
  writeState?: (gitDir: string, state: OpenSessionsState) => Promise<void>;
  /** Whether an empty open set may overwrite the snapshot (only after a successful restore). */
  allowEmpty?: boolean;
  /** Checked right before writing: false once the project stopped saving. */
  isActive?: () => boolean;
  previousBranches?: string[];
}

/** Persist the currently-open worktree sessions, re-opened when the project next starts.
 *
 *  Returns the branches written, or null when nothing was written. An empty open
 *  set is only written with `allowEmpty`, i.e. once a restore has succeeded, so
 *  sessions closed on purpose stay closed; otherwise the last non-empty snapshot is kept. */
export async function saveOpenSessionsSnapshot(deps: SessionSnapshotDependencies): Promise<string[] | null> {
  const projectRoot = resolve(deps.projectRoot);
  const sessionName = buildProjectSessionName(projectRoot);
  const hasSessionWindows = deps.windows.some((window) => window.sessionName === sessionName);

  const worktrees = hasSessionWindows ? await deps.git.listLiveWorktrees(projectRoot) : [];
  const branches = computeOpenBranches({ worktrees, windows: deps.windows, sessionName, projectDir: projectRoot });
  if (branches.length === 0 && !deps.allowEmpty) return null;

  const previous = deps.previousBranches;
  if (previous?.length === branches.length && branches.every((branch, index) => branch === previous[index])) {
    return null;
  }
  const now = deps.now ?? ((): Date => new Date());
  const writeState = deps.writeState ?? writeOpenSessionsState;
  const gitDir = await deps.git.resolveWorktreeGitDir(projectRoot);
  if (deps.isActive && !deps.isActive()) return null;
  await writeState(gitDir, buildOpenSessionsState(branches, now()));
  return branches;
}

export interface SessionSnapshotProject {
  git: Pick<GitGateway, "listLiveWorktrees" | "resolveWorktreeGitDir">;
  projectRoot: string;
  allowEmpty: boolean;
}

/** The server-wide saver of every project's open sessions. */
export interface SessionSnapshotLoop {
  /** Start saving a project's open sessions. Returns the function that stops it. */
  register: (project: SessionSnapshotProject) => () => void;
  /** Save changed projects and periodically check for Git-only changes. */
  tick: () => Promise<void>;
}

export interface SessionSnapshotLoopDependencies {
  tmux: Pick<TmuxGateway, "listWindows">;
  now?: () => Date;
  writeState?: (gitDir: string, state: OpenSessionsState) => Promise<void>;
}

/** Lists tmux once per tick for all registered projects. Nothing is written when
 *  tmux can't be listed (e.g. tmux died): that would clobber the very data the
 *  restore needs. */
export function createSessionSnapshotLoop(deps: SessionSnapshotLoopDependencies): SessionSnapshotLoop {
  const projects = new Set<
    SessionSnapshotProject & {
      sessionName: string;
      lastSignature: string | null;
      lastCheckedAt: number;
      previousBranches?: string[];
    }
  >();
  const now = deps.now ?? ((): Date => new Date());

  const tick = async (): Promise<void> => {
    const registered = [...projects];
    if (registered.length === 0) return;
    let windows: TmuxWindowSummary[];
    try {
      windows = await deps.tmux.listWindows();
    } catch {
      return;
    }

    for (const project of registered) {
      const signature = sessionWindowSignature(windows, project.sessionName);
      const checkedAt = now().getTime();
      if (!projects.has(project)) continue;
      if (signature === project.lastSignature && checkedAt - project.lastCheckedAt < SESSION_SNAPSHOT_REFRESH_MS) {
        continue;
      }
      try {
        const branches = await saveOpenSessionsSnapshot({
          git: project.git,
          projectRoot: project.projectRoot,
          allowEmpty: project.allowEmpty,
          windows,
          now,
          ...(project.previousBranches ? { previousBranches: project.previousBranches } : {}),
          ...(deps.writeState ? { writeState: deps.writeState } : {}),
          isActive: () => projects.has(project),
        });
        project.lastSignature = signature;
        project.lastCheckedAt = checkedAt;
        if (branches) {
          project.previousBranches = branches;
          log.debug(
            `[session-snapshot] project=${project.projectRoot} saved ${branches.length} open session(s): ${branches.join(", ")}`,
          );
        }
      } catch (error) {
        log.warn(
          `[session-snapshot] project=${project.projectRoot} save failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  return {
    register: (project) => {
      const entry = {
        ...project,
        sessionName: buildProjectSessionName(project.projectRoot),
        lastSignature: null,
        lastCheckedAt: 0,
      };
      projects.add(entry);
      return (): void => {
        projects.delete(entry);
      };
    },
    tick,
  };
}

/** Run the loop every `intervalMs`. Returns the function that stops it. */
export function startSessionSnapshotLoop(
  loop: Pick<SessionSnapshotLoop, "tick">,
  intervalMs: number = DEFAULT_SESSION_SNAPSHOT_INTERVAL_MS,
): () => void {
  log.info(`[session-snapshot] loop started (interval: ${intervalMs}ms)`);
  return startSerializedInterval(loop.tick, intervalMs);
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
  tmux: Pick<TmuxGateway, "listWindows">;
  /** The project's tmux session. */
  sessionName: string;
  /** Brings the worktree list up to date. */
  reconcile: () => Promise<void>;
  /** The live worktree on `branch`, or null when it no longer exists. */
  findWorktree: (branch: string) => { worktreeId: string } | null;
  /** Opens the worktree and returns where its window is. */
  openWorktree: (worktreeId: string, branch: string) => Promise<TmuxTarget>;
  /** Stops the restore before the next branch (e.g. the project was removed). */
  isStopped: () => boolean;
}

/** The tmux windows, or none when no tmux server runs. Any other tmux failure
 *  throws: treating it as "nothing open" would re-open (kill and recreate) live sessions. */
async function listWindowsOrThrow(tmux: Pick<TmuxGateway, "listWindows">): Promise<TmuxWindowSummary[]> {
  try {
    return await tmux.listWindows();
  } catch (error) {
    if (isTmuxNoServerError(error instanceof Error ? error.message : String(error))) return [];
    throw error;
  }
}

/** Re-open every saved session that is closed, one at a time; a failure to open
 *  one doesn't stop the others, but a failure to list tmux windows aborts the restore. */
export async function restoreOpenSessions(deps: RestoreSessionsDependencies): Promise<RestoreSessionsResult> {
  const result: RestoreSessionsResult = { restored: [], skipped: [], failed: [] };
  const branches = await deps.readSavedBranches();
  if (branches.length === 0) return result;

  await listWindowsOrThrow(deps.tmux);
  await deps.reconcile();
  for (const branch of branches) {
    if (deps.isStopped()) break;
    const worktree = deps.findWorktree(branch);
    if (!worktree) {
      result.skipped.push({ branch, reason: "worktree no longer exists" });
      continue;
    }
    const windows = await listWindowsOrThrow(deps.tmux);
    if (findWindow(windows, deps.sessionName, worktree.worktreeId, branch)) {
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

export const SESSION_RESTORE_TIMEOUT_MS = 5 * 60_000;

export interface StartupRestoreDependencies {
  /** Re-opens the saved sessions of the project, checking `isStopped` before each one. */
  restore: (isStopped: () => boolean) => Promise<RestoreSessionsResult>;
  /** Starts the snapshot saver and returns its stop function. */
  startSnapshotMonitor: (allowEmpty: boolean) => () => void;
  /** Names the project in the logs. */
  label: string;
  timeoutMs?: number;
}

/** Restore the saved sessions in the background, then start the snapshot saver.
 *
 *  The saver only starts once the restore has settled (or timed out, which also
 *  stops the restore): a save while sessions are still being re-opened would
 *  replace the snapshot with a partial set. Only a restore that ran to the end
 *  without failures lets the saver write an empty set. Returns a stop function;
 *  stopping stops the restore and keeps the saver from starting. */
export function startSessionsWithRestore(deps: StartupRestoreDependencies): () => void {
  const timeoutMs = deps.timeoutMs ?? SESSION_RESTORE_TIMEOUT_MS;
  let stopped = false;
  let timedOut = false;
  let stopMonitor: (() => void) | null = null;

  const startMonitor = (allowEmpty: boolean): void => {
    if (!stopped && !stopMonitor) stopMonitor = deps.startSnapshotMonitor(allowEmpty);
  };

  const timer = setTimeout(() => {
    timedOut = true;
    log.warn(`[sessions:restore] project=${deps.label} timed out after ${timeoutMs}ms; starting the saver`);
    startMonitor(false);
  }, timeoutMs);

  void deps
    .restore(() => stopped || timedOut)
    .then((result) => {
      log.info(
        `[sessions:restore] project=${deps.label} restored=${result.restored.length} skipped=${result.skipped.length} failed=${result.failed.length}`,
      );
      for (const { branch, error } of result.failed) {
        log.warn(`[sessions:restore] project=${deps.label} branch=${branch} failed: ${error}`);
      }
      return !timedOut && result.failed.length === 0;
    })
    .catch((error: unknown) => {
      log.error(
        `[sessions:restore] project=${deps.label} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    })
    .then((succeeded) => {
      clearTimeout(timer);
      startMonitor(succeeded);
    });

  return (): void => {
    stopped = true;
    clearTimeout(timer);
    stopMonitor?.();
    stopMonitor = null;
  };
}
