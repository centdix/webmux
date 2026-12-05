import { describeOneshotOutcome, type OneshotConfig } from "@webmux/api-contract";
import { startSerializedInterval } from "../lib/async";
import { log } from "../lib/log";
import { readWorktreeMeta } from "../adapters/fs";
import { resolveWorktreeGitDir } from "../adapters/git";
import { isTmuxNoServerError, type TmuxGateway, type TmuxWindowSummary } from "../adapters/tmux";
import { findWindow } from "./worktree-identity";
import type { ProjectRuntime } from "./project-runtime";
import type { LifecycleService } from "./lifecycle-service";
import type { ManagedWorktreeRuntimeState, OneshotMeta, OneshotOutcome, PrEntry, WorktreeMeta } from "../domain/model";

const POLL_INTERVAL_MS = 3_000;
/** Idle/stopped/error can be transient (agent between tool calls). Wait this long
 *  with a terminal status before firing the close. */
const IDLE_GRACE_MS = 15_000;

export interface OneshotWatcherDependencies {
  projectRuntime: ProjectRuntime;
  /** Only the methods the watcher actually uses — narrowed so tests can mock
   *  precisely instead of casting through `unknown as LifecycleService`. */
  lifecycleService: Pick<LifecycleService, "closeWorktree" | "disarmOneshot">;
  /** Read live each tick: the runtime's session state is only as fresh as the last reconcile. */
  tmux: Pick<TmuxGateway, "listWindows">;
  /** The project's tmux session. */
  sessionName: string;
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

/** The tmux windows, or null when tmux could not be read. No tmux server means no windows. */
async function listLiveWindows(tmux: OneshotWatcherDependencies["tmux"]): Promise<TmuxWindowSummary[] | null> {
  try {
    return await tmux.listWindows();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (isTmuxNoServerError(msg)) return [];
    log.warn(`[oneshot-watcher] listing tmux windows failed — ${msg}`);
    return null;
  }
}

async function processWorktree(
  worktree: ManagedWorktreeRuntimeState,
  sessionExists: boolean,
  deps: OneshotWatcherDependencies,
): Promise<void> {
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
  // reads as running gets the grace too, to ride out a window being recreated. A run whose
  // session is gone when it ends reports `sessionClosed`, whatever the agent status.
  const isTerminal = agentLifecycle === "stopped" || agentLifecycle === "error";
  const finishedStatus = isTerminal || agentLifecycle === "idle" || agentLifecycle === "closed" ? agentLifecycle : null;
  const sessionGone = !sessionExists;
  if (finishedStatus === null && !sessionGone) {
    state.idleSinceMs = null;
    return;
  }
  if (state.idleSinceMs === null) state.idleSinceMs = now();
  const stable = isTerminal || now() - state.idleSinceMs >= idleGrace;
  if (!stable) return;

  state.inFlight = true;
  try {
    const outcome: OneshotOutcome =
      sessionGone || finishedStatus === null
        ? { kind: "sessionClosed" }
        : { kind: "agentFinished", agentStatus: finishedStatus, prOpened: await hasOpenedPr(worktree, deps) };

    // Disarm (recording the outcome) before closing, so the watcher doesn't
    // re-trigger on the next poll and clients see the outcome while the session
    // is still up. A false return means the run was disarmed meanwhile (the user
    // took over during the PR sync): its outcome is already recorded, so leave
    // it and the session alone. Mirror to the in-memory runtime so snapshots
    // carry the outcome immediately, without waiting for a reconcile pass.
    if (!(await deps.lifecycleService.disarmOneshot(worktreeId, outcome))) return;
    log.info(`[oneshot-watcher] ${branch}: ${describeOneshotOutcome(outcome)} — firing end-of-run actions`);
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
  // Every arming path (create, reopen in oneshot mode, Linear auto-create)
  // reconciles the meta into the runtime and every disarm mirrors there, so the
  // runtime alone tells which runs are armed: with none, the tick does no I/O.
  // The meta read confirms an armed run.
  const candidates = deps.projectRuntime.listWorktrees().filter((wt) => wt.oneshot !== null);
  if (candidates.length === 0) return;
  // A window closed by hand fires no agent event, so no reconcile may follow:
  // check tmux itself, falling back to the runtime state when tmux can't be read.
  const windows = await listLiveWindows(deps.tmux);
  for (const wt of candidates) {
    const sessionExists = windows
      ? findWindow(windows, deps.sessionName, wt.worktreeId, wt.branch) !== null
      : wt.session.exists;
    await processWorktree(wt, sessionExists, deps);
  }
}

/** Start periodic polling for armed oneshot worktrees. Returns a cleanup function.
 *  The runtime is empty until a first reconcile, so the watcher runs one itself:
 *  a run armed before a server restart is picked up without waiting for a read. */
export function startOneshotWatcher(deps: OneshotWatcherDependencies & { reconcile: () => Promise<void> }): () => void {
  log.info("[oneshot-watcher] monitor started");
  let reconciled = false;
  return startSerializedInterval(async () => {
    if (!reconciled) {
      try {
        await deps.reconcile();
        reconciled = true;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        log.warn(`[oneshot-watcher] startup reconcile failed — ${msg}`);
        return;
      }
    }
    await runOneshotWatch(deps);
  }, deps.pollIntervalMs ?? POLL_INTERVAL_MS);
}

/** Test/reset helper — clears the per-branch idle timer state. */
export function resetOneshotWatcherState(): void {
  states.clear();
}

/** Map the wire-side `OneshotConfig` (all-optional fields) to the persisted
 *  `OneshotMeta` shape (autoCloseOnDone has a definite boolean). Default is
 *  `true` — callers must opt out explicitly. */
export function normalizeOneshotConfig(input: OneshotConfig | undefined): OneshotMeta | undefined {
  if (!input) return undefined;
  return { autoCloseOnDone: input.autoCloseOnDone ?? true };
}

/** Clear the worktree's oneshot watch state, if armed, recording the run's
 *  outcome as `userTookOver`. Called from every user-interaction endpoint so any
 *  browser action ("the human took over") short-circuits the server-side
 *  auto-close. Also updates the in-memory runtime state so the next snapshot
 *  carries the outcome without waiting for a reconciliation pass — the CLI
 *  exits on it. */
export async function disarmOneshotIfArmed(
  deps: Pick<OneshotWatcherDependencies, "projectRuntime" | "lifecycleService">,
  worktreeId: string,
  reason: string,
): Promise<void> {
  try {
    const outcome = { kind: "userTookOver" } as const;
    const disarmed = await deps.lifecycleService.disarmOneshot(worktreeId, outcome);
    if (!disarmed) return;
    log.info(`[oneshot-watcher] ${worktreeId}: disarmed by ${reason}`);
    if (deps.projectRuntime.getWorktree(worktreeId)) deps.projectRuntime.setOneshot(worktreeId, null, outcome);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    log.warn(`[oneshot-watcher] disarm failed for ${worktreeId} (${reason}): ${msg}`);
  }
}
