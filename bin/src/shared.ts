import { dirname, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { createHubApi, type PendingWorktreeCreation, type ProjectApi, type ProjectWorktreeSnapshot, type WorktreeCreationPhase } from "@webmux/api-contract";
import { run } from "../../backend/src/lib/shell";

// Generic process/git/repo primitives live in the backend lib so backend code
// (e.g. project setup) can share them; re-export here so existing CLI imports
// from "./shared" keep working.
export { run, which, getGitRoot, detectProjectName, type RunResult } from "../../backend/src/lib/shell";

/**
 * Thrown by argparse functions to signal usage errors (e.g. missing flag value,
 * unknown option). Caught at the command entry point so the CLI can print the
 * help banner alongside the message.
 */
export class CommandUsageError extends Error {}

/** True for a failed connection to the server (fetch rejected before any HTTP response). Bun throws a
 *  `TypeError`/`Error` with `code: "ConnectionRefused"` (or `ConnectionClosed`/`FailedToOpenSocket`); Node-style
 *  runtimes throw `TypeError: fetch failed`, whose `cause.code` is an errno such as `ECONNREFUSED`. */
export function isConnectionError(error: Error): boolean {
  const codeOf = (value: unknown): unknown => (value as { code?: unknown } | null)?.code;
  const code = codeOf(error) ?? codeOf(error.cause);
  if (typeof code === "string") {
    return code === "ConnectionRefused" || code === "ConnectionClosed" || code === "FailedToOpenSocket" || code.startsWith("ECONN");
  }
  return error instanceof TypeError && error.message === "fetch failed";
}

/**
 * When the webmux server isn't reachable the bare error message is unhelpful to
 * users. Returns a friendly "Is the server running?" hint for connection
 * failures (detected structurally, never by message text) and leaves every
 * other error's message untouched.
 */
export function formatServerError(error: unknown, port: number): string {
  if (error instanceof Error) {
    return isConnectionError(error) ? `Could not connect to webmux server on port ${port}. Is it running?` : error.message;
  }
  return String(error);
}

export async function withServerConnection<T>(port: number, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw new Error(formatServerError(error, port));
  }
}

/** Resolve a directory to its canonical project (git) root — the shared root
 *  even from a linked worktree — matching the server's `projectRoot()`. Returns
 *  null when the dir isn't a git work tree (or git is unavailable). */
export function resolveProjectRoot(cwd: string = process.cwd()): string | null {
  try {
    const common = run("git", ["rev-parse", "--git-common-dir"], { cwd });
    if (common.success) {
      const commonDir = common.stdout.toString().trim();
      if (commonDir) return dirname(resolve(cwd, commonDir));
    }
    const top = run("git", ["rev-parse", "--show-toplevel"], { cwd });
    return top.success ? top.stdout.toString().trim() : null;
  } catch {
    return null;
  }
}

/** Canonicalize a filesystem path for equality comparison: collapse symlinks,
 *  trailing slashes, and `.`/`..` segments. The server stores each project's git
 *  root via its own `projectRoot()`, which is `resolve`-based and does not follow
 *  symlinks — so a CLI invoked from a symlinked cwd (or with a trailing slash)
 *  could compute a different-but-equivalent string. Realpathing both sides at
 *  compare time makes the match robust; falls back to `resolve` if the path is
 *  gone (it normally exists, since the server is local). */
function canonicalizePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Origin of the local webmux server on `port`. */
export function serverOrigin(port: number): string {
  return `http://localhost:${port}`;
}

/** Prefix of the served project at `projectDir` on the running server. Every
 *  per-project route lives under `/api/projects/<prefix>`, so a server-backed CLI
 *  command needs it to build its project client.
 *  Throws a CommandUsageError when `projectDir` isn't a git repo (no project to
 *  scope to) or when its root resolves but isn't a served project. */
export async function resolveServedProjectPrefix(port: number, projectDir: string = process.cwd()): Promise<string> {
  const root = resolveProjectRoot(projectDir);
  if (!root) {
    throw new CommandUsageError(
      `Not inside a git repository, so webmux can't tell which project this command targets. cd into a project served by webmux (\`webmux project ls\` lists them) and try again.`,
    );
  }
  const { projects } = await createHubApi({ origin: serverOrigin(port) }).fetchProjects();
  const target = canonicalizePath(root);
  const match = projects.find((project) => canonicalizePath(project.path) === target);
  if (!match) {
    throw new CommandUsageError(
      `This project (${root}) isn't served by webmux on port ${port}. Run \`webmux project add\` or start \`webmux serve\` in it first.`,
    );
  }
  return match.prefix;
}

/** An in-process runtime that writes `control.env` must embed the project
 *  prefix or the agent's status hooks POST to an unrouted path. Best-effort:
 *  returns `undefined` when the prefix can't be resolved (no server running, or
 *  the repo isn't a served project) so the caller writes no control URL at all
 *  rather than a wrong one. Status self-heals when the worktree is next
 *  opened/refreshed from a dashboard. */
export async function resolveProjectPrefix(port: number, projectDir: string = process.cwd()): Promise<string | undefined> {
  try {
    return await resolveServedProjectPrefix(port, projectDir);
  } catch {
    return undefined;
  }
}

/** The worktree listed under `branch` by the served project, null when there is none. */
export async function findWorktreeOrNull(api: ProjectApi, branch: string): Promise<ProjectWorktreeSnapshot | null> {
  const { worktrees } = await api.fetchWorktrees();
  const matches = worktrees.filter((worktree) => worktree.branch === branch);
  return matches.find((worktree) => worktree.creation === null) ?? matches[0] ?? null;
}

/** {@link findWorktreeOrNull}, throwing when no worktree has the branch. */
export async function findWorktree(api: ProjectApi, branch: string): Promise<ProjectWorktreeSnapshot> {
  const worktree = await findWorktreeOrNull(api, branch);
  if (!worktree) throw new Error(`Worktree not found: ${branch}`);
  return worktree;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** The served project's view of one worktree: its snapshot once it exists, or
 *  its pending creation while its branch is still being named. */
export interface WorktreePollState {
  worktree: ProjectWorktreeSnapshot | null;
  pending: PendingWorktreeCreation | null;
}

/** Polls the project snapshot for `worktreeId` until `check` returns a value.
 *  Resolves null once `timeoutMs` passes or `signal` aborts. Failed polls are retried.
 *  `delayFirstPoll` waits one interval before the first poll. */
export async function waitForWorktree<T>(
  api: ProjectApi,
  worktreeId: string,
  check: (state: WorktreePollState) => T | null,
  options: { intervalMs: number; timeoutMs?: number; signal?: AbortSignal; delayFirstPoll?: boolean },
): Promise<T | null> {
  const deadline = options.timeoutMs === undefined ? Infinity : Date.now() + options.timeoutMs;
  if (options.delayFirstPoll) await sleep(options.intervalMs, options.signal);
  while (!options.signal?.aborted && Date.now() < deadline) {
    try {
      const snapshot = await api.fetchProject();
      if (options.signal?.aborted) break;
      const result = check({
        worktree: snapshot.worktrees.find((worktree) => worktree.id === worktreeId) ?? null,
        pending: snapshot.pendingCreations.find((creation) => creation.id === worktreeId) ?? null,
      });
      if (result !== null) return result;
    } catch {
      // The server may be momentarily busy; retry next tick.
    }
    await sleep(options.intervalMs, options.signal);
  }
  return null;
}

/** Reports each creation phase of `worktreeId` seen while `request` is in flight; resolves with its result.
 *  Best-effort: the first poll waits one interval and phases shorter than the interval can be missed, so a
 *  fast request may report none. Never delays the request's outcome on an in-flight poll. */
export async function watchWorktreeCreation<T>(
  api: ProjectApi,
  worktreeId: string,
  request: Promise<T>,
  onPhase: (phase: WorktreeCreationPhase) => void,
  intervalMs = 1000,
): Promise<T> {
  const controller = new AbortController();
  const seen = new Set<WorktreeCreationPhase>();
  void waitForWorktree(api, worktreeId, ({ worktree, pending }) => {
    const phase = worktree?.creation?.phase ?? pending?.phase;
    if (phase && !seen.has(phase)) {
      seen.add(phase);
      onPhase(phase);
    }
    return null;
  }, { intervalMs, signal: controller.signal, delayFirstPoll: true });
  try {
    return await request;
  } finally {
    controller.abort();
  }
}
