import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { RestoreSessionsResponse } from "@webmux/api-contract";
import {
  buildOpenSessionsState,
  computeOpenBranches,
  restoreOpenSessions,
  saveOpenSessionsSnapshot,
  startSessionsWithRestore,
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
          listLiveWorktrees: async () => [
            worktree(PROJECT_DIR, "main"),
            worktree("/repo/wt/feature-a", "feature-a"),
          ],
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
});

describe("restoreOpenSessions", () => {
  const worktrees: Record<string, { worktreeId: string; open: boolean }> = {
    "feature-open": { worktreeId: "wt-open", open: true },
    "feature-closed": { worktreeId: "wt-closed", open: false },
    "feature-broken": { worktreeId: "wt-broken", open: false },
    "feature-busy": { worktreeId: "wt-busy", open: false },
  };

  it("opens closed saved sessions and reports the skipped and failed ones", async () => {
    const opened: string[] = [];
    const result = await restoreOpenSessions({
      readSavedBranches: async () => ["feature-open", "feature-gone", "feature-broken", "feature-busy", "feature-closed"],
      findWorktree: (branch) => worktrees[branch] ?? null,
      openWorktree: async (worktreeId) => {
        opened.push(worktreeId);
        if (worktreeId === "wt-broken") throw new Error("tmux exploded");
        if (worktreeId === "wt-busy") throw new WorktreeBusyError("Worktree is being removed: feature-busy");
        return { session: "wm-repo", windowTarget: `wm-repo:=${worktreeId}` };
      },
    });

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
    const result = await restoreOpenSessions({
      readSavedBranches: async () => [],
      findWorktree: () => {
        throw new Error("unexpected lookup");
      },
      openWorktree: async () => {
        throw new Error("unexpected open");
      },
    });

    expect(result).toEqual({ restored: [], skipped: [], failed: [] });
  });
});

describe("startSessionsWithRestore", () => {
  const EMPTY: RestoreSessionsResponse = { restored: [], skipped: [], failed: [] };
  const spies = [spyOn(log, "info").mockImplementation(() => {}), spyOn(log, "warn").mockImplementation(() => {}), spyOn(log, "error").mockImplementation(() => {})];
  const [info, warn, error] = spies;

  afterEach(() => {
    for (const spy of spies) spy.mockClear();
  });

  function deferred(): { promise: Promise<RestoreSessionsResponse>; resolve: (value: RestoreSessionsResponse) => void; reject: (reason: Error) => void } {
    let resolve: (value: RestoreSessionsResponse) => void = () => {};
    let reject: (reason: Error) => void = () => {};
    const promise = new Promise<RestoreSessionsResponse>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeDeps(restore: () => Promise<RestoreSessionsResponse>) {
    const events: string[] = [];
    return {
      events,
      deps: {
        label: "/repo",
        restore: async (): Promise<RestoreSessionsResponse> => {
          events.push("restore");
          return await restore();
        },
        startSnapshotMonitor: (): (() => void) => {
          events.push("monitor:start");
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

    expect(events).toEqual(["restore", "monitor:start"]);
    expect(info).toHaveBeenCalledWith("[sessions:restore] project=/repo restored=1 skipped=1 failed=1");
    expect(warn).toHaveBeenCalledWith("[sessions:restore] project=/repo branch=feature-c failed: boom");

    stop();
    expect(events).toEqual(["restore", "monitor:start", "monitor:stop"]);
  });

  it("logs a failed restore instead of throwing and still starts the saver", async () => {
    const { events, deps } = makeDeps(async () => {
      throw new Error("tmux down");
    });

    startSessionsWithRestore(deps);
    await Bun.sleep(0);

    expect(events).toEqual(["restore", "monitor:start"]);
    expect(error).toHaveBeenCalledWith("[sessions:restore] project=/repo failed: tmux down");
  });

  it("never starts the saver when stopped before the restore settles", async () => {
    const pending = deferred();
    const { events, deps } = makeDeps(() => pending.promise);

    const stop = startSessionsWithRestore(deps);
    stop();
    pending.resolve(EMPTY);
    await Bun.sleep(0);

    expect(events).toEqual(["restore"]);
  });
});
