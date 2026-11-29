import { startSerializedInterval } from "../lib/async";
import { log } from "../lib/log";
import { readWorktreeMeta } from "../adapters/fs";
import { resolveWorktreeGitDir } from "../adapters/git";
import type { ProjectRuntime } from "./project-runtime";
import type { LifecycleService } from "./lifecycle-service";
import type { ManagedWorktreeRuntimeState, OneshotOutcome, PrEntry, WorktreeMeta } from "../domain/model";

const POLL_INTERVAL_MS = 3_000;
/** Idle/stopped/error can be transient (agent between tool calls). Wait this long
 *  with a terminal status before firing the close. */
const IDLE_GRACE_MS = 15_000;

export interface OneshotWatcherDependencies {
  projectRuntime: ProjectRuntime;
  /** Only the methods the watcher actually uses — narrowed so tests can mock
   *  precisely instead of casting through `unknown as LifecycleService`. */
  lifecycleService: Pick<LifecycleService, "closeWorktree" | "disarmOneshot">;
  /** Force a PR sync for the worktree and return its PRs, to catch a PR the agent
   *  just opened. Defaults to the PRs already on the runtime state. */
  refreshPrs?: (worktree: ManagedWorktreeRuntimeState) => Promise<PrEntry[]>;
  /** Override for tests. Defaults to the real filesystem adapter. */
  readWorktreeMeta?: (path: string) => Promise<WorktreeMeta | null>;
  /** Override for tests. Defaults to {@link POLL_INTERVAL_MS}. */
  pollIntervalMs?: number;
  /** Override for tests. Defaults to {@link IDLE_GRACE_MS}. */
  idleGraceMs?: number;
  /** Override for tests. Defaults to `Date.now`. */
  now?: () => number;
}

/** Meta lives in the worktree's git dir, not in the checkout; a worktree whose
 *  checkout has vanished reads as disarmed. */
async function readWorktreeMetaAtPath(path: string): Promise<WorktreeMeta | null> {
  let gitDir: string;
  try {
    gitDir = await resolveWorktreeGitDir(path);
  } catch {
    return null;
  }
  return await readWorktreeMeta(gitDir);
}

interface WatchState {
  idleSinceMs: number | null;
  inFlight: boolean;
}

const states = new Map<string, WatchState>();

function getState(worktreeId: string): WatchState {
  let state = states.get(worktreeId);
  if (!state) {
    state = { idleSinceMs: null, inFlight: false };
    states.set(worktreeId, state);
  }
  return state;
}

async function hasOpenedPr(worktree: ManagedWorktreeRuntimeState, deps: OneshotWatcherDependencies): Promise<boolean> {
  if (!deps.refreshPrs) return worktree.prs.length > 0;
  try {
    return (await deps.refreshPrs(worktree)).length > 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    log.warn(`[oneshot-watcher] ${worktree.branch}: PR sync failed — ${msg}`);
    return worktree.prs.length > 0;
  }
}

function describeOutcome(outcome: OneshotOutcome): string {
  switch (outcome.kind) {
    case "agentFinished":
      return `agent ${outcome.agentStatus} ${outcome.prOpened ? "after opening PR" : "without opening a PR"}`;
    case "sessionClosed":
      return "session closed while the agent was running";
    case "userTookOver":
      return "user took over";
  }
}

async function processWorktree(worktree: ManagedWorktreeRuntimeState, deps: OneshotWatcherDependencies): Promise<void> {
  const { worktreeId, branch } = worktree;
  const agentLifecycle = worktree.agent.lifecycle;
  const readMeta = deps.readWorktreeMeta ?? readWorktreeMetaAtPath;
  const idleGrace = deps.idleGraceMs ?? IDLE_GRACE_MS;
  const now = deps.now ?? (() => Date.now());

  const meta = await readMeta(worktree.path);
  if (!meta?.oneshot) {
    // Disarmed (or never armed) — drop any tracked state and skip.
    states.delete(worktreeId);
    return;
  }

  const state = getState(worktreeId);
  if (state.inFlight) return;

  // `stopped` / `error` are explicit terminal signals from the agent runtime —
  // fire immediately. `closed` is ambiguous: it's also the default lifecycle for
  // a freshly upserted worktree before the agent's first event arrives, so a 3s
  // watcher cadence would otherwise close an empty cold-start
  // session. Treat it like `idle` (needs the grace window) — a real terminal
  // close stays `closed` past the grace; a cold-start resolves to running/idle
  // before the grace expires. A session that vanished while the agent still
  // reads as running gets the grace too, to ride out reconcile gaps.
  const isTerminal = agentLifecycle === "stopped" || agentLifecycle === "error";
  const isIdle = agentLifecycle === "idle" || agentLifecycle === "closed";
  const sessionGone = !isTerminal && !isIdle && !worktree.session.exists;
  if (!isTerminal && !isIdle && !sessionGone) {
    state.idleSinceMs = null;
    return;
  }
  if (state.idleSinceMs === null) state.idleSinceMs = now();
  const stable = isTerminal || now() - state.idleSinceMs >= idleGrace;
  if (!stable) return;

  state.inFlight = true;
  try {
    const outcome: OneshotOutcome = isTerminal || isIdle
      ? { kind: "agentFinished", agentStatus: agentLifecycle, prOpened: await hasOpenedPr(worktree, deps) }
      : { kind: "sessionClosed" };
    log.info(`[oneshot-watcher] ${branch}: ${describeOutcome(outcome)} — firing end-of-run actions`);

    // Disarm (recording the outcome) before closing, so the watcher doesn't
    // re-trigger on the next poll and clients see the outcome while the session
    // is still up. Mirror to the in-memory runtime so snapshots carry it
    // immediately, without waiting for a reconcile pass.
    await deps.lifecycleService.disarmOneshot(worktreeId, outcome);
    if (deps.projectRuntime.getWorktree(worktreeId)) deps.projectRuntime.setOneshot(worktreeId, null, outcome);

    if (meta.oneshot.autoCloseOnDone && outcome.kind === "agentFinished") {
      try {
        await deps.lifecycleService.closeWorktree(worktreeId);
        log.info(`[oneshot-watcher] ${branch}: closed session`);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        log.error(`[oneshot-watcher] ${branch}: close failed — ${msg}`);
      }
    }
  } finally {
    states.delete(worktreeId);
  }
}

export async function runOneshotWatch(deps: OneshotWatcherDependencies): Promise<void> {
  // Intentionally NOT gated on dashboard activity: a CLI-only or label-triggered
  // oneshot run produces no browser hits, but is exactly the case we need to act on.
  for (const wt of deps.projectRuntime.listWorktrees()) {
    if (wt.source !== "oneshot") continue;
    await processWorktree(wt, deps);
  }
}

/** Start periodic polling for armed oneshot worktrees. Returns a cleanup function. */
export function startOneshotWatcher(deps: OneshotWatcherDependencies): () => void {
  log.info("[oneshot-watcher] monitor started");
  return startSerializedInterval(
    () => runOneshotWatch(deps),
    deps.pollIntervalMs ?? POLL_INTERVAL_MS,
  );
}

/** Test/reset helper — clears the per-branch idle timer state. */
export function resetOneshotWatcherState(): void {
  states.clear();
}
