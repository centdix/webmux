import { beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeWorktreeMeta } from "../adapters/fs";
import { resolveWorktreeGitDir } from "../adapters/git";
import {
  runOneshotWatch,
  resetOneshotWatcherState,
  startOneshotWatcher,
  type OneshotWatcherDependencies,
} from "../services/oneshot-watcher-service";
import type { TmuxWindowSummary } from "../adapters/tmux";
import type {
  AgentLifecycle,
  ManagedWorktreeRuntimeState,
  OneshotOutcome,
  PrEntry,
  WorktreeMeta,
  WorktreeSource,
} from "../domain/model";
import type { LifecycleService } from "../services/lifecycle-service";
import type { ProjectRuntime } from "../services/project-runtime";

type OneshotLifecycleMock = Pick<LifecycleService, "closeWorktree" | "disarmOneshot">;

function makeWorktree(overrides: {
  branch: string;
  path?: string;
  source?: WorktreeSource;
  lifecycle?: AgentLifecycle;
  prs?: ManagedWorktreeRuntimeState["prs"];
  sessionExists?: boolean;
  oneshot?: ManagedWorktreeRuntimeState["oneshot"];
}): ManagedWorktreeRuntimeState {
  const path = overrides.path ?? `/tmp/wt-${overrides.branch}`;
  return {
    worktreeId: `id-${overrides.branch}`,
    branch: overrides.branch,
    label: null,
    baseBranch: null,
    path,
    profile: "default",
    agentName: "claude",
    source: overrides.source ?? "oneshot",
    oneshot: overrides.oneshot === undefined ? { autoCloseOnDone: true } : overrides.oneshot,
    oneshotOutcome: null,
    agentTerminalStale: false,
    git: { exists: true, branch: overrides.branch, dirty: false, aheadCount: 0, currentCommit: null },
    session: { exists: overrides.sessionExists ?? true, sessionName: null, windowName: overrides.branch, paneCount: 1 },
    agent: {
      runtime: "host",
      lifecycle: overrides.lifecycle ?? "running",
      lastStartedAt: null,
      lastEventAt: null,
      lastError: null,
    },
    services: [],
    prs: overrides.prs ?? [],
    tabs: [],
    activeTabId: null,
  };
}

function makeMeta(oneshot: WorktreeMeta["oneshot"] | undefined): WorktreeMeta {
  return {
    schemaVersion: 1,
    worktreeId: "id-x",
    branch: "feature/x",
    createdAt: "2026-05-01T00:00:00.000Z",
    profile: "default",
    agent: "claude",
    runtime: "host",
    startupEnvValues: {},
    ...(oneshot ? { oneshot } : {}),
  };
}

function makeRuntime(worktrees: ManagedWorktreeRuntimeState[]): ProjectRuntime {
  // Stub only the methods the watcher exercises. setOneshot mutates the array in
  // place so a follow-up listWorktrees() reflects the disarm.
  return {
    listWorktrees: () => worktrees,
    getWorktree: (worktreeId: string) => worktrees.find((wt) => wt.worktreeId === worktreeId) ?? null,
    setOneshot: (
      worktreeId: string,
      oneshot: ManagedWorktreeRuntimeState["oneshot"],
      outcome: ManagedWorktreeRuntimeState["oneshotOutcome"],
    ) => {
      const target = worktrees.find((wt) => wt.worktreeId === worktreeId);
      if (target) {
        target.oneshot = oneshot;
        target.oneshotOutcome = outcome;
      }
      return target ?? null;
    },
  } as unknown as ProjectRuntime;
}

function makeLifecycle(): {
  service: OneshotLifecycleMock;
  closeCalls: string[];
  disarmCalls: string[];
  outcomes: OneshotOutcome[];
} {
  const closeCalls: string[] = [];
  const disarmCalls: string[] = [];
  const outcomes: OneshotOutcome[] = [];
  const service: OneshotLifecycleMock = {
    closeWorktree: mock(async (worktreeId: string) => {
      closeCalls.push(worktreeId);
    }),
    disarmOneshot: mock(async (worktreeId: string, outcome: OneshotOutcome) => {
      disarmCalls.push(worktreeId);
      outcomes.push(outcome);
      return true;
    }),
  };
  return { service, closeCalls, disarmCalls, outcomes };
}

const SESSION_NAME = "wm-project";

/** Live tmux windows: one per worktree whose runtime session reads as open, unless the test overrides it. */
function watch(
  deps: Omit<OneshotWatcherDependencies, "tmux" | "sessionName"> & Partial<OneshotWatcherDependencies>,
): Promise<void> {
  const tmux = {
    listWindows: async (): Promise<TmuxWindowSummary[]> =>
      deps.projectRuntime
        .listWorktrees()
        .filter((wt) => wt.session.exists)
        .map((wt) => ({
          sessionName: SESSION_NAME,
          windowName: `wm-${wt.branch}`,
          paneCount: 1,
          worktreeId: wt.worktreeId,
          role: "main",
        })),
  };
  return runOneshotWatch({ tmux, sessionName: SESSION_NAME, ...deps });
}

describe("oneshot-watcher-service", () => {
  beforeEach(() => {
    resetOneshotWatcherState();
  });

  it("does no I/O when no run is armed, even on a finished oneshot worktree", async () => {
    const lc = makeLifecycle();
    const readMeta = mock(async () => makeMeta({ autoCloseOnDone: true }));
    const listWindows = mock(async (): Promise<TmuxWindowSummary[]> => []);
    await watch({
      projectRuntime: makeRuntime([
        makeWorktree({ branch: "feat/a", source: "ui", lifecycle: "idle", oneshot: null }),
        makeWorktree({ branch: "feat/b", source: "oneshot", lifecycle: "idle", oneshot: null }),
      ]),
      lifecycleService: lc.service,
      tmux: { listWindows },
      readWorktreeMeta: readMeta,
      idleGraceMs: 0,
      now: () => 0,
    });
    expect(readMeta).not.toHaveBeenCalled();
    expect(listWindows).not.toHaveBeenCalled();
    expect(lc.closeCalls).toEqual([]);
  });

  it("skips when meta is missing oneshot block (disarmed)", async () => {
    const lc = makeLifecycle();
    await watch({
      projectRuntime: makeRuntime([makeWorktree({ branch: "feat/a", lifecycle: "idle" })]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta(undefined),
      idleGraceMs: 0,
      now: () => 0,
    });
    expect(lc.closeCalls).toEqual([]);
    expect(lc.disarmCalls).toEqual([]);
  });

  it("does not fire while agent is still running", async () => {
    const lc = makeLifecycle();
    await watch({
      projectRuntime: makeRuntime([makeWorktree({ branch: "feat/a", lifecycle: "running" })]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 0,
      now: () => 0,
    });
    expect(lc.closeCalls).toEqual([]);
  });

  it("waits the idle grace before firing on idle", async () => {
    const lc = makeLifecycle();
    let nowMs = 1000;
    const deps = {
      projectRuntime: makeRuntime([makeWorktree({ branch: "feat/a", lifecycle: "idle" as AgentLifecycle })]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 5_000,
      now: () => nowMs,
    };
    await watch(deps);
    expect(lc.closeCalls).toEqual([]);
    nowMs += 1_000;
    await watch(deps);
    expect(lc.closeCalls).toEqual([]);
    nowMs += 5_000;
    await watch(deps);
    expect(lc.closeCalls).toEqual(["id-feat/a"]);
    expect(lc.disarmCalls).toEqual(["id-feat/a"]);
  });

  it("fires immediately on stopped without waiting for grace", async () => {
    const lc = makeLifecycle();
    await watch({
      projectRuntime: makeRuntime([makeWorktree({ branch: "feat/a", lifecycle: "stopped" })]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 60_000,
      now: () => 0,
    });
    expect(lc.closeCalls).toEqual(["id-feat/a"]);
  });

  it("respects autoCloseOnDone=false: disarms without closing", async () => {
    const lc = makeLifecycle();
    await watch({
      projectRuntime: makeRuntime([makeWorktree({ branch: "feat/a", lifecycle: "stopped" })]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: false }),
      idleGraceMs: 0,
      now: () => 0,
    });
    expect(lc.closeCalls).toEqual([]);
    expect(lc.disarmCalls).toEqual(["id-feat/a"]);
  });

  it("still disarms when closeWorktree throws", async () => {
    const lc = makeLifecycle();
    lc.service.closeWorktree = mock(async () => {
      throw new Error("tmux gone");
    });
    await watch({
      projectRuntime: makeRuntime([makeWorktree({ branch: "feat/a", lifecycle: "stopped" })]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 0,
      now: () => 0,
    });
    expect(lc.disarmCalls).toEqual(["id-feat/a"]);
  });

  it("does not immediately fire on a freshly upserted closed worktree (cold-start guard)", async () => {
    // `closed` is the default lifecycle before the agent's first event arrives.
    // If the watcher fired right away it would close an empty session.
    const lc = makeLifecycle();
    const deps = {
      projectRuntime: makeRuntime([makeWorktree({ branch: "feat/a", lifecycle: "closed" as AgentLifecycle })]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 60_000,
      now: () => 0,
    };
    await watch(deps);
    expect(lc.closeCalls).toEqual([]);
    expect(lc.disarmCalls).toEqual([]);
  });

  it("fires on `closed` once the idle grace has elapsed (genuine close)", async () => {
    const lc = makeLifecycle();
    let nowMs = 1_000;
    const deps = {
      projectRuntime: makeRuntime([makeWorktree({ branch: "feat/a", lifecycle: "closed" as AgentLifecycle })]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 5_000,
      now: () => nowMs,
    };
    await watch(deps);
    expect(lc.closeCalls).toEqual([]);
    nowMs += 6_000;
    await watch(deps);
    expect(lc.closeCalls).toEqual(["id-feat/a"]);
    expect(lc.disarmCalls).toEqual(["id-feat/a"]);
  });

  it("records the outcome on the snapshot state before closing the session", async () => {
    const lc = makeLifecycle();
    const worktree = makeWorktree({ branch: "feat/a", lifecycle: "stopped" });
    const outcomesWhenClosing: ManagedWorktreeRuntimeState["oneshotOutcome"][] = [];
    lc.service.closeWorktree = mock(async () => {
      outcomesWhenClosing.push(worktree.oneshotOutcome);
    });
    await watch({
      projectRuntime: makeRuntime([worktree]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 0,
      now: () => 0,
    });
    const expected: OneshotOutcome = { kind: "agentFinished", agentStatus: "stopped", prOpened: false };
    expect(lc.outcomes).toEqual([expected]);
    expect(worktree.oneshotOutcome).toEqual(expected);
    expect(outcomesWhenClosing).toEqual([expected]);
  });

  it("decides prOpened from a forced PR sync", async () => {
    const lc = makeLifecycle();
    const pr: PrEntry = {
      repo: "o/r",
      number: 7,
      state: "open",
      isDraft: false,
      reviewDecision: "none",
      url: "https://github.com/o/r/pull/7",
      updatedAt: "t0",
      ciStatus: "none",
      ciChecks: [],
      comments: [],
    };
    const worktree = makeWorktree({ branch: "feat/a", lifecycle: "idle" });
    await watch({
      projectRuntime: makeRuntime([worktree]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      refreshPrs: async () => [pr],
      idleGraceMs: 0,
      now: () => 0,
    });
    expect(worktree.oneshotOutcome).toEqual({ kind: "agentFinished", agentStatus: "idle", prOpened: true });
  });

  it("falls back to the known PRs when the forced sync fails", async () => {
    const lc = makeLifecycle();
    const worktree = makeWorktree({ branch: "feat/a", lifecycle: "idle" });
    await watch({
      projectRuntime: makeRuntime([worktree]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      refreshPrs: async () => {
        throw new Error("gh down");
      },
      idleGraceMs: 0,
      now: () => 0,
    });
    expect(worktree.oneshotOutcome).toEqual({ kind: "agentFinished", agentStatus: "idle", prOpened: false });
  });

  it("records sessionClosed once a running agent's session has been gone for the grace", async () => {
    const lc = makeLifecycle();
    let nowMs = 1_000;
    const worktree = makeWorktree({ branch: "feat/a", lifecycle: "running", sessionExists: false });
    const deps = {
      projectRuntime: makeRuntime([worktree]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 5_000,
      now: () => nowMs,
    };
    await watch(deps);
    expect(lc.disarmCalls).toEqual([]);
    nowMs += 6_000;
    await watch(deps);
    expect(worktree.oneshotOutcome).toEqual({ kind: "sessionClosed" });
    expect(lc.disarmCalls).toEqual(["id-feat/a"]);
    expect(lc.closeCalls).toEqual([]);
  });

  it("watches a ui-created worktree reopened in oneshot mode", async () => {
    const lc = makeLifecycle();
    const worktree = makeWorktree({
      branch: "feat/a",
      source: "ui",
      lifecycle: "stopped",
      oneshot: { autoCloseOnDone: true },
    });
    await watch({
      projectRuntime: makeRuntime([worktree]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 0,
      now: () => 0,
    });
    expect(worktree.oneshotOutcome).toEqual({ kind: "agentFinished", agentStatus: "stopped", prOpened: false });
    expect(lc.closeCalls).toEqual(["id-feat/a"]);
  });

  it("leaves the outcome and session alone when the run was disarmed during the PR sync", async () => {
    const lc = makeLifecycle();
    lc.service.disarmOneshot = mock(async () => false);
    const worktree = makeWorktree({ branch: "feat/a", lifecycle: "stopped" });
    worktree.oneshotOutcome = { kind: "userTookOver" };
    await watch({
      projectRuntime: makeRuntime([worktree]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 0,
      now: () => 0,
    });
    expect(worktree.oneshotOutcome).toEqual({ kind: "userTookOver" });
    expect(lc.closeCalls).toEqual([]);
  });

  it("reports sessionClosed when the session is gone as the run ends, whatever the agent status", async () => {
    const lc = makeLifecycle();
    const worktree = makeWorktree({ branch: "feat/a", lifecycle: "stopped", sessionExists: false });
    await watch({
      projectRuntime: makeRuntime([worktree]),
      lifecycleService: lc.service,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 0,
      now: () => 0,
    });
    expect(worktree.oneshotOutcome).toEqual({ kind: "sessionClosed" });
    expect(lc.closeCalls).toEqual([]);
  });

  it("records sessionClosed when tmux has no window although the runtime still reads the session as open", async () => {
    const lc = makeLifecycle();
    let nowMs = 1_000;
    const worktree = makeWorktree({ branch: "feat/a", lifecycle: "running", sessionExists: true });
    const deps = {
      projectRuntime: makeRuntime([worktree]),
      lifecycleService: lc.service,
      tmux: { listWindows: async (): Promise<TmuxWindowSummary[]> => [] },
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 5_000,
      now: () => nowMs,
    };
    await watch(deps);
    expect(lc.disarmCalls).toEqual([]);
    nowMs += 6_000;
    await watch(deps);
    expect(worktree.oneshotOutcome).toEqual({ kind: "sessionClosed" });
    expect(lc.closeCalls).toEqual([]);
  });

  it("trusts the runtime session state when tmux can't be read", async () => {
    const lc = makeLifecycle();
    const worktree = makeWorktree({ branch: "feat/a", lifecycle: "running", sessionExists: true });
    await watch({
      projectRuntime: makeRuntime([worktree]),
      lifecycleService: lc.service,
      tmux: {
        listWindows: async (): Promise<TmuxWindowSummary[]> => {
          throw new Error("tmux: permission denied");
        },
      },
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      idleGraceMs: 0,
      now: () => 0,
    });
    expect(lc.disarmCalls).toEqual([]);
  });

  it("reconciles once at start so a run armed before a restart is picked up", async () => {
    const lc = makeLifecycle();
    const worktrees: ManagedWorktreeRuntimeState[] = [];
    const projectRuntime = makeRuntime(worktrees);
    const reconcile = mock(async () => {
      if (worktrees.length === 0) worktrees.push(makeWorktree({ branch: "feat/a", lifecycle: "stopped" }));
    });
    const stop = startOneshotWatcher({
      projectRuntime,
      lifecycleService: lc.service,
      tmux: { listWindows: async (): Promise<TmuxWindowSummary[]> => [] },
      sessionName: SESSION_NAME,
      reconcile,
      readWorktreeMeta: async () => makeMeta({ autoCloseOnDone: true }),
      pollIntervalMs: 60_000,
    });
    try {
      for (let i = 0; i < 50 && lc.disarmCalls.length === 0; i++) await Bun.sleep(1);
    } finally {
      stop();
    }
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(worktrees[0]?.oneshotOutcome).toEqual({ kind: "sessionClosed" });
  });

  it("reads meta from the worktree's git dir when no reader is injected", async () => {
    const root = await mkdtemp(join(tmpdir(), "webmux-oneshot-watcher-"));
    const git = (args: string[], cwd: string) => {
      const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
      if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
    };
    try {
      const repo = join(root, "repo");
      const worktreePath = join(root, "wt");
      git(["init", "-q", "-b", "main", repo], root);
      git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], repo);
      git(["worktree", "add", "-q", "-b", "feat/a", worktreePath], repo);
      await writeWorktreeMeta(await resolveWorktreeGitDir(worktreePath), makeMeta({ autoCloseOnDone: true }));

      const lc = makeLifecycle();
      await watch({
        projectRuntime: makeRuntime([makeWorktree({ branch: "feat/a", path: worktreePath, lifecycle: "stopped" })]),
        lifecycleService: lc.service,
      });

      expect(lc.closeCalls).toEqual(["id-feat/a"]);
      expect(lc.disarmCalls).toEqual(["id-feat/a"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
