import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import {
  buildOpenSessionsState,
  computeOpenBranches,
  restoreOpenSessions,
  saveOpenSessionsSnapshot,
  startSessionsWithRestore,
  type RestoreSessionsDependencies,
  type RestoreSessionsResult,
} from "../services/session-restore-service";
import { log } from "../lib/log";
import { buildProjectSessionName, buildWorktreeWindowName } from "../adapters/tmux";
import { WorktreeBusyError } from "../services/lifecycle-service";
import { OPEN_SESSIONS_STATE_VERSION, type OpenSessionsState } from "../domain/model";
import type { GitWorktreeEntry } from "../adapters/git";
import type { TmuxWindowSummary } from "../adapters/tmux";

const PROJECT_DIR = "/repo";
const SESSION = buildProjectSessionName(PROJECT_DIR);

function worktree(path: string, branch: string | null): GitWorktreeEntry {
  return { path, branch, head: null, detached: false, bare: false };
}

function window(windowName: string, sessionName = SESSION): TmuxWindowSummary {
  return { sessionName, windowName, paneCount: 1, worktreeId: null, role: null };
}

describe("computeOpenBranches", () => {
  it("returns only branches whose worktree window is open in the project session", () => {
    const branches = computeOpenBranches({
      worktrees: [
        worktree(PROJECT_DIR, "main"),
        worktree("/repo/wt/feature-a", "feature-a"),
        worktree("/repo/wt/feature-b", "feature-b"),
        worktree("/repo/wt/feature-c", "feature-c"),
      ],
      windows: [
        window(buildWorktreeWindowName("feature-a")),
        window(buildWorktreeWindowName("feature-c")),
        window(buildWorktreeWindowName("feature-b"), "some-other-session"),
      ],
      sessionName: SESSION,
      projectDir: PROJECT_DIR,
    });

    expect(branches).toEqual(["feature-a", "feature-c"]);
  });

  it("excludes the project root worktree and bare entries", () => {
    const bare: GitWorktreeEntry = { path: "/repo/.bare", branch: null, head: null, detached: false, bare: true };
    const branches = computeOpenBranches({
      worktrees: [worktree(PROJECT_DIR, "main"), bare],
      windows: [window(buildWorktreeWindowName("main"))],
      sessionName: SESSION,
      projectDir: PROJECT_DIR,
    });

    expect(branches).toEqual([]);
  });

  it("falls back to the directory name when a worktree has no branch", () => {
    const branches = computeOpenBranches({
      worktrees: [worktree("/repo/wt/detached", null)],
      windows: [window(buildWorktreeWindowName("detached"))],
      sessionName: SESSION,
      projectDir: PROJECT_DIR,
    });

    expect(branches).toEqual(["detached"]);
  });
});

describe("buildOpenSessionsState", () => {
  it("stamps the schema version and savedAt", () => {
    const state = buildOpenSessionsState(["a", "b"], new Date("2026-06-27T12:00:00.000Z"));
    expect(state).toEqual({
      schemaVersion: OPEN_SESSIONS_STATE_VERSION,
      savedAt: "2026-06-27T12:00:00.000Z",
      branches: ["a", "b"],
    });
  });
});

describe("saveOpenSessionsSnapshot", () => {
  function makeDeps(windows: TmuxWindowSummary[]) {
    const writes: Array<{ gitDir: string; state: OpenSessionsState }> = [];
    return {
      writes,
      deps: {
        git: {
          listLiveWorktrees: async () => [worktree(PROJECT_DIR, "main"), worktree("/repo/wt/feature-a", "feature-a")],
          resolveWorktreeGitDir: async (cwd: string) => `${cwd}/.git`,
        },
        tmux: { listWindows: async () => windows },
        projectRoot: PROJECT_DIR,
        now: () => new Date("2026-06-27T12:00:00.000Z"),
        writeState: async (gitDir: string, state: OpenSessionsState) => {
          writes.push({ gitDir, state });
        },
      },
    };
  }

  it("writes the open branches when at least one session is open", async () => {
    const { writes, deps } = makeDeps([window(buildWorktreeWindowName("feature-a"))]);
    const branches = await saveOpenSessionsSnapshot(deps);

    expect(branches).toEqual(["feature-a"]);
    expect(writes).toEqual([
      {
        gitDir: `${PROJECT_DIR}/.git`,
        state: {
          schemaVersion: OPEN_SESSIONS_STATE_VERSION,
          savedAt: "2026-06-27T12:00:00.000Z",
          branches: ["feature-a"],
        },
      },
    ]);
  });

  it("does not overwrite the snapshot when nothing is open (reboot safety)", async () => {
    const { writes, deps } = makeDeps([]);
    const branches = await saveOpenSessionsSnapshot(deps);

    expect(branches).toBeNull();
    expect(writes).toEqual([]);
  });

  it("writes an empty set when allowed after a successful restore", async () => {
    const { writes, deps } = makeDeps([]);
    const branches = await saveOpenSessionsSnapshot({ ...deps, allowEmpty: true });

    expect(branches).toEqual([]);
    expect(writes.map((write) => write.state.branches)).toEqual([[]]);
  });

  it("never writes when tmux can't be listed, even when empty writes are allowed", async () => {
    const { writes, deps } = makeDeps([]);
    const branches = await saveOpenSessionsSnapshot({
      ...deps,
      allowEmpty: true,
      tmux: {
        listWindows: async () => {
          throw new Error("tmux timed out");
        },
      },
    });

    expect(branches).toBeNull();
    expect(writes).toEqual([]);
  });
});

describe("restoreOpenSessions", () => {
  const worktreeIds: Record<string, string> = {
    "feature-open": "wt-open",
    "feature-closed": "wt-closed",
    "feature-broken": "wt-broken",
    "feature-busy": "wt-busy",
  };

  function makeDeps(overrides: Partial<RestoreSessionsDependencies> = {}) {
    const opened: string[] = [];
    const deps: RestoreSessionsDependencies = {
      readSavedBranches: async () => [
        "feature-open",
        "feature-gone",
        "feature-broken",
        "feature-busy",
        "feature-closed",
      ],
      tmux: { listWindows: async () => [window(buildWorktreeWindowName("feature-open"))] },
      sessionName: SESSION,
      reconcile: async () => {},
      findWorktree: (branch) => (worktreeIds[branch] ? { worktreeId: worktreeIds[branch] } : null),
      openWorktree: async (worktreeId) => {
        opened.push(worktreeId);
        if (worktreeId === "wt-broken") throw new Error("tmux exploded");
        if (worktreeId === "wt-busy") throw new WorktreeBusyError("Worktree is being removed: feature-busy");
        return { session: "wm-repo", windowTarget: `wm-repo:=${worktreeId}` };
      },
      isStopped: () => false,
      ...overrides,
    };
    return { opened, deps };
  }

  it("opens closed saved sessions and reports the skipped and failed ones", async () => {
    const { opened, deps } = makeDeps();
    const result = await restoreOpenSessions(deps);

    expect(opened).toEqual(["wt-broken", "wt-busy", "wt-closed"]);
    expect(result).toEqual({
      restored: [{ branch: "feature-closed", tmux: { session: "wm-repo", windowTarget: "wm-repo:=wt-closed" } }],
      skipped: [
        { branch: "feature-open", reason: "already open" },
        { branch: "feature-gone", reason: "worktree no longer exists" },
        { branch: "feature-busy", reason: "busy" },
      ],
      failed: [{ branch: "feature-broken", error: "tmux exploded" }],
    });
  });

  it("restores nothing when no session was saved", async () => {
    const { opened, deps } = makeDeps({
      readSavedBranches: async () => [],
      findWorktree: () => {
        throw new Error("unexpected lookup");
      },
    });

    expect(await restoreOpenSessions(deps)).toEqual({ restored: [], skipped: [], failed: [] });
    expect(opened).toEqual([]);
  });

  it("aborts without opening anything when tmux windows can't be listed", async () => {
    let reconciled = false;
    const { opened, deps } = makeDeps({
      tmux: {
        listWindows: async () => {
          throw new Error("list tmux windows failed: timeout");
        },
      },
      reconcile: async () => {
        reconciled = true;
      },
    });

    await expect(restoreOpenSessions(deps)).rejects.toThrow("list tmux windows failed: timeout");
    expect(opened).toEqual([]);
    expect(reconciled).toBe(false);
  });

  it("aborts when tmux stops answering partway through", async () => {
    let calls = 0;
    const { opened, deps } = makeDeps({
      readSavedBranches: async () => ["feature-closed", "feature-broken"],
      tmux: {
        listWindows: async () => {
          calls += 1;
          if (calls > 2) throw new Error("list tmux windows failed: timeout");
          return [];
        },
      },
    });

    await expect(restoreOpenSessions(deps)).rejects.toThrow("timeout");
    expect(opened).toEqual(["wt-closed"]);
  });

  it("opens every saved session when no tmux server is running", async () => {
    const { opened, deps } = makeDeps({
      readSavedBranches: async () => ["feature-open", "feature-closed"],
      tmux: {
        listWindows: async () => {
          throw new Error("list tmux windows failed: no server running on /tmp/tmux-1000/default");
        },
      },
    });

    await restoreOpenSessions(deps);
    expect(opened).toEqual(["wt-open", "wt-closed"]);
  });

  it("stops opening sessions once stopped", async () => {
    let stopped = false;
    const { opened, deps } = makeDeps({
      readSavedBranches: async () => ["feature-closed", "feature-broken", "feature-busy"],
      openWorktree: async (worktreeId) => {
        opened.push(worktreeId);
        stopped = true;
        return { session: "wm-repo", windowTarget: `wm-repo:=${worktreeId}` };
      },
      isStopped: () => stopped,
    });

    const result = await restoreOpenSessions(deps);
    expect(opened).toEqual(["wt-closed"]);
    expect(result.restored.map((entry) => entry.branch)).toEqual(["feature-closed"]);
  });
});

describe("startSessionsWithRestore", () => {
  const EMPTY: RestoreSessionsResult = { restored: [], skipped: [], failed: [] };
  let info: Mock<typeof log.info>;
  let warn: Mock<typeof log.warn>;
  let error: Mock<typeof log.error>;

  beforeEach(() => {
    info = spyOn(log, "info").mockImplementation(() => {});
    warn = spyOn(log, "warn").mockImplementation(() => {});
    error = spyOn(log, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  });

  function deferred(): {
    promise: Promise<RestoreSessionsResult>;
    resolve: (value: RestoreSessionsResult) => void;
    reject: (reason: Error) => void;
  } {
    let resolve: (value: RestoreSessionsResult) => void = () => {};
    let reject: (reason: Error) => void = () => {};
    const promise = new Promise<RestoreSessionsResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeDeps(restore: (isStopped: () => boolean) => Promise<RestoreSessionsResult>, timeoutMs?: number) {
    const events: string[] = [];
    return {
      events,
      deps: {
        label: "/repo",
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        restore: async (isStopped: () => boolean): Promise<RestoreSessionsResult> => {
          events.push("restore");
          return await restore(isStopped);
        },
        startSnapshotMonitor: (allowEmpty: boolean): (() => void) => {
          events.push(`monitor:start allowEmpty=${allowEmpty}`);
          return (): void => {
            events.push("monitor:stop");
          };
        },
      },
    };
  }

  it("restores once without blocking and starts the saver only after the restore settles", async () => {
    const pending = deferred();
    const { events, deps } = makeDeps(() => pending.promise);

    const stop = startSessionsWithRestore(deps);
    expect(events).toEqual(["restore"]);

    await Bun.sleep(0);
    expect(events).toEqual(["restore"]);

    pending.resolve({
      restored: [{ branch: "feature-a", tmux: { session: "wm-repo", windowTarget: "wm-repo:=wm-feature-a" } }],
      skipped: [{ branch: "feature-b", reason: "already open" }],
      failed: [{ branch: "feature-c", error: "boom" }],
    });
    await Bun.sleep(0);

    expect(events).toEqual(["restore", "monitor:start allowEmpty=false"]);
    expect(info).toHaveBeenCalledWith("[sessions:restore] project=/repo restored=1 skipped=1 failed=1");
    expect(warn).toHaveBeenCalledWith("[sessions:restore] project=/repo branch=feature-c failed: boom");

    stop();
    expect(events).toEqual(["restore", "monitor:start allowEmpty=false", "monitor:stop"]);
  });

  it("lets the saver write an empty set after a successful restore", async () => {
    const { events, deps } = makeDeps(async () => EMPTY);

    const stop = startSessionsWithRestore(deps);
    await Bun.sleep(0);

    expect(events).toEqual(["restore", "monitor:start allowEmpty=true"]);
    stop();
  });

  it("logs a failed restore instead of throwing and starts the saver with the empty-write guard", async () => {
    const { events, deps } = makeDeps(async () => {
      throw new Error("tmux down");
    });

    const stop = startSessionsWithRestore(deps);
    await Bun.sleep(0);

    expect(events).toEqual(["restore", "monitor:start allowEmpty=false"]);
    expect(error).toHaveBeenCalledWith("[sessions:restore] project=/repo failed: tmux down");
    stop();
  });

  it("never starts the saver when stopped before the restore settles, and stops the restore", async () => {
    const pending = deferred();
    let isStopped: () => boolean = () => false;
    const { events, deps } = makeDeps((check) => {
      isStopped = check;
      return pending.promise;
    });

    const stop = startSessionsWithRestore(deps);
    await Bun.sleep(0);
    expect(isStopped()).toBe(false);
    stop();
    expect(isStopped()).toBe(true);
    pending.resolve(EMPTY);
    await Bun.sleep(0);

    expect(events).toEqual(["restore"]);
  });

  it("starts the guarded saver and stops the restore when the restore times out", async () => {
    const pending = deferred();
    let isStopped: () => boolean = () => false;
    const { events, deps } = makeDeps((check) => {
      isStopped = check;
      return pending.promise;
    }, 5);

    const stop = startSessionsWithRestore(deps);
    await Bun.sleep(20);

    expect(isStopped()).toBe(true);
    expect(events).toEqual(["restore", "monitor:start allowEmpty=false"]);
    expect(warn).toHaveBeenCalledWith("[sessions:restore] project=/repo timed out after 5ms; starting the saver");

    pending.resolve(EMPTY);
    await Bun.sleep(0);
    expect(events).toEqual(["restore", "monitor:start allowEmpty=false"]);
    stop();
  });
});
