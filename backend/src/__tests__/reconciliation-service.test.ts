import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  GitDiff,
  GitForkPoint,
  GitGateway,
  GitWorktreeEntry,
  GitWorktreeStatus,
  TryGitCommandResult,
  UnpushedCommit,
} from "../adapters/git";
import type { PortProbe } from "../adapters/port-probe";
import type { TmuxBatch, TmuxGateway, TmuxWindowSummary } from "../adapters/tmux";
import {
  buildProjectSessionName,
  buildWorktreeParkingWindowName,
  buildWorktreeWindowName,
  WM_WINDOW_ROLE_OPTION,
  WM_WORKTREE_ID_OPTION,
} from "../adapters/tmux";
import { writeWorktreeMeta, updateWorktreePrs } from "../adapters/fs";
import { ProjectRuntime } from "../services/project-runtime";
import { ReconciliationService } from "../services/reconciliation-service";
import { makeUnmanagedWorktreeId } from "../services/worktree-identity";
import { runFakeBatch } from "./fake-tmux-batch";

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

class FakeGitGateway implements GitGateway {
  constructor(
    private readonly worktrees: GitWorktreeEntry[],
    private readonly gitDirs: Map<string, string>,
    private readonly statuses: Map<string, GitWorktreeStatus>,
    private readonly liveWorktrees?: GitWorktreeEntry[],
  ) {}

  async resolveRepoRoot(dir: string): Promise<string | null> {
    return dir;
  }

  async resolveWorktreeRoot(cwd: string): Promise<string> {
    return cwd;
  }

  async resolveWorktreeGitDir(cwd: string): Promise<string> {
    const gitDir = this.gitDirs.get(cwd);
    if (!gitDir) throw new Error(`Missing git dir for ${cwd}`);
    return gitDir;
  }

  async listWorktrees(): Promise<GitWorktreeEntry[]> {
    return this.worktrees;
  }

  async listLiveWorktrees(): Promise<GitWorktreeEntry[]> {
    return [...(this.liveWorktrees ?? this.worktrees)];
  }

  async listLocalBranches(): Promise<string[]> {
    return [];
  }

  async listRemoteBranches(): Promise<string[]> {
    return [];
  }

  async readWorktreeStatus(cwd: string): Promise<GitWorktreeStatus> {
    return this.statuses.get(cwd) ?? { dirty: false, aheadCount: 0, currentCommit: null };
  }

  async readStatus(): Promise<string> {
    return "";
  }

  async createWorktree(): Promise<void> {
    throw new Error("not implemented");
  }

  async removeWorktree(): Promise<void> {
    throw new Error("not implemented");
  }

  async deleteBranch(): Promise<void> {
    throw new Error("not implemented");
  }

  async currentBranch(): Promise<string> {
    return "main";
  }

  async readDiff(): Promise<GitDiff> {
    return { diff: "", truncated: false };
  }

  async findForkPoint(): Promise<GitForkPoint | null> {
    return null;
  }

  async listUnpushedCommits(): Promise<UnpushedCommit[]> {
    return [];
  }

  async countUnsavedCommits(): Promise<number> {
    return 0;
  }

  async fetchBranch(_repoRoot: string, _remote: string, _branch: string): Promise<TryGitCommandResult> {
    return { ok: true, stdout: "" };
  }

  async fastForwardMerge(_repoRoot: string, _ref: string): Promise<TryGitCommandResult> {
    return { ok: true, stdout: "" };
  }

  async hardReset(_repoRoot: string, _ref: string): Promise<TryGitCommandResult> {
    return { ok: true, stdout: "" };
  }
}

class FakeTmuxGateway implements TmuxGateway {
  readonly renamed: Array<{ sessionName: string; windowName: string; newName: string }> = [];
  readonly options: Array<{ sessionName: string; windowName: string; option: string; value: string }> = [];
  readonly killedWindows: Array<{ sessionName: string; windowName: string }> = [];

  constructor(private readonly windows: TmuxWindowSummary[]) {}

  async getPaneId(_target: string): Promise<string> {
    return "%0";
  }

  async createParkedPane(_opts: {
    sessionName: string;
    parkingWindow: string;
    cwd: string;
    command: string;
    worktreeId?: string;
  }): Promise<string> {
    return "%99";
  }

  async swapPanes(_source: string, _destination: string): Promise<void> {}

  async killPane(_target: string): Promise<void> {}

  async batch(build: (tmux: TmuxBatch) => void): Promise<void> {
    await runFakeBatch(this, build);
  }

  async ensureServer(): Promise<void> {
    throw new Error("not implemented");
  }

  async ensureSession(): Promise<void> {
    throw new Error("not implemented");
  }

  async hasWindow(sessionName: string, windowName: string): Promise<boolean> {
    return this.windows.some((window) => window.sessionName === sessionName && window.windowName === windowName);
  }

  async killWindow(sessionName: string, windowName: string): Promise<void> {
    this.killedWindows.push({ sessionName, windowName });
    const index = this.windows.findIndex(
      (window) => window.sessionName === sessionName && window.windowName === windowName,
    );
    if (index >= 0) this.windows.splice(index, 1);
  }

  async createWindow(): Promise<void> {
    throw new Error("not implemented");
  }

  async splitWindow(): Promise<void> {
    throw new Error("not implemented");
  }

  async renameWindow(sessionName: string, windowName: string, newName: string): Promise<void> {
    this.renamed.push({ sessionName, windowName, newName });
    const window = this.windows.find((entry) => entry.sessionName === sessionName && entry.windowName === windowName);
    if (window) window.windowName = newName;
  }

  async setWindowOption(sessionName: string, windowName: string, option: string, value: string): Promise<void> {
    this.options.push({ sessionName, windowName, option, value });
    const window = this.windows.find((entry) => entry.sessionName === sessionName && entry.windowName === windowName);
    if (!window) return;
    if (option === WM_WORKTREE_ID_OPTION) window.worktreeId = value;
    if (option === WM_WINDOW_ROLE_OPTION) window.role = value === "parking" ? "parking" : "main";
  }

  async setPaneOption(): Promise<void> {}

  async runCommand(): Promise<void> {
    throw new Error("not implemented");
  }

  async selectPane(): Promise<void> {
    throw new Error("not implemented");
  }

  async listWindows(): Promise<TmuxWindowSummary[]> {
    return this.windows.map((window) => ({ ...window }));
  }
}

function fakeWindow(
  overrides: Partial<TmuxWindowSummary> & Pick<TmuxWindowSummary, "sessionName" | "windowName">,
): TmuxWindowSummary {
  return {
    paneCount: 1,
    worktreeId: null,
    role: null,
    ...overrides,
  };
}

class FakePortProbe implements PortProbe {
  readonly calls: number[] = [];

  constructor(
    private readonly listening = new Set<number>(),
    private readonly onProbe?: (port: number) => Promise<void> | void,
  ) {}

  async isListening(port: number): Promise<boolean> {
    this.calls.push(port);
    await this.onProbe?.(port);
    return this.listening.has(port);
  }
}

function deferred(): Deferred {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((res) => {
      resolve = res;
    }),
    resolve,
  };
}

describe("ReconciliationService", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("reconciles managed worktrees into the runtime and removes stale entries", async () => {
    const repoRoot = "/repo/project";
    const managedPath = "/repo/project/__worktrees/feature-search";
    const managedGitDir = await mkdtemp(join(tmpdir(), "webmux-reconcile-managed-"));
    tempDirs.push(managedGitDir);

    await writeWorktreeMeta(managedGitDir, {
      schemaVersion: 1,
      worktreeId: "wt_feature",
      branch: "feature/search",
      baseBranch: "main",
      createdAt: "2026-03-06T00:00:00.000Z",
      profile: "default",
      agent: "claude",
      runtime: "host",
      startupEnvValues: {},
    });
    await updateWorktreePrs(managedGitDir, () => [
      {
        repo: "org/repo",
        number: 77,
        state: "open",
        isDraft: false,
        reviewDecision: "none",
        url: "https://github.com/org/repo/pull/77",
        updatedAt: "2026-03-06T00:05:00.000Z",
        ciStatus: "success",
        ciChecks: [],
        comments: [],
      },
    ]);

    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "wt_stale",
      managed: true,
      branch: "feature/stale",
      path: "/repo/project/__worktrees/feature-stale",
      runtime: "host",
    });

    const git = new FakeGitGateway(
      [
        { path: repoRoot, branch: "main", head: "aaa111", detached: false, bare: false },
        { path: managedPath, branch: "feature/search", head: "bbb222", detached: false, bare: false },
      ],
      new Map([[managedPath, managedGitDir]]),
      new Map([[managedPath, { dirty: true, aheadCount: 2, currentCommit: "bbb222" }]]),
    );
    const tmux = new FakeTmuxGateway([
      fakeWindow({
        sessionName: buildProjectSessionName(repoRoot),
        windowName: buildWorktreeWindowName("feature/search"),
        paneCount: 3,
      }),
    ]);

    const service = new ReconciliationService({
      git,
      tmux,
      portProbe: new FakePortProbe(new Set([3010])),
      runtime,
      portRegistrations: { list: () => [{ label: "frontend", port: 3010, keep: false }] },
    });

    await service.reconcile(repoRoot);

    const state = runtime.getWorktree("wt_feature");
    expect(state).not.toBeNull();
    expect(state?.branch).toBe("feature/search");
    expect(state?.baseBranch).toBe("main");
    expect(state?.createdAt).toBe("2026-03-06T00:00:00.000Z");
    expect(state?.profile).toBe("default");
    expect(state?.git.dirty).toBe(true);
    expect(state?.git.aheadCount).toBe(2);
    expect(state?.git.currentCommit).toBe("bbb222");
    expect(state?.session.exists).toBe(true);
    expect(state?.session.paneCount).toBe(3);
    expect(state?.services).toEqual([
      {
        name: "frontend",
        port: 3010,
        running: true,
        url: null,
      },
    ]);
    expect(state?.prs).toEqual([
      {
        repo: "org/repo",
        number: 77,
        state: "open",
        isDraft: false,
        reviewDecision: "none",
        url: "https://github.com/org/repo/pull/77",
        updatedAt: "2026-03-06T00:05:00.000Z",
        ciStatus: "success",
        ciChecks: [],
        comments: [],
      },
    ]);
    expect(runtime.getWorktree("wt_stale")).toBeNull();
  });

  it("surfaces only the worktree's running registrations as services", async () => {
    const repoRoot = "/repo/project";
    const managedPath = "/repo/project/__worktrees/feature-ports";
    const managedGitDir = await mkdtemp(join(tmpdir(), "webmux-reconcile-ports-"));
    tempDirs.push(managedGitDir);

    await writeWorktreeMeta(managedGitDir, {
      schemaVersion: 1,
      worktreeId: "wt_ports",
      branch: "feature/ports",
      createdAt: "2026-03-06T00:00:00.000Z",
      profile: "default",
      agent: "claude",
      runtime: "host",
      startupEnvValues: {},
    });

    const runtime = new ProjectRuntime();
    const git = new FakeGitGateway(
      [
        { path: repoRoot, branch: "main", head: "aaa111", detached: false, bare: false },
        { path: managedPath, branch: "feature/ports", head: "bbb222", detached: false, bare: false },
      ],
      new Map([[managedPath, managedGitDir]]),
      new Map([[managedPath, { dirty: false, aheadCount: 0, currentCommit: "bbb222" }]]),
    );
    const listCalls: Array<[string, string]> = [];
    const service = new ReconciliationService({
      git,
      tmux: new FakeTmuxGateway([]),
      portProbe: new FakePortProbe(new Set([4100])),
      runtime,
      portRegistrations: {
        list: (projectDir, worktreeId) => {
          listCalls.push([projectDir, worktreeId]);
          return [
            { label: "web", port: 4100, keep: false },
            { label: "api", port: 4101, keep: false },
          ];
        },
      },
    });

    await service.reconcile(repoRoot);

    expect(listCalls).toEqual([[repoRoot, "wt_ports"]]);
    expect(runtime.getWorktree("wt_ports")?.services).toEqual([{ name: "web", port: 4100, running: true, url: null }]);
  });

  it("keeps the existing window after an in-worktree branch rename and renames it in place", async () => {
    // Repro: `git checkout -b feature/new` inside the worktree. The live tmux window is still
    // named after the old branch. Identity must come from the @wm_worktree_id anchor, so the
    // worktree stays "open" and the window is renamed in place instead of being orphaned.
    const repoRoot = "/repo/project";
    const managedPath = "/repo/project/__worktrees/feature-rename";
    const managedGitDir = await mkdtemp(join(tmpdir(), "webmux-reconcile-rename-"));
    tempDirs.push(managedGitDir);

    await writeWorktreeMeta(managedGitDir, {
      schemaVersion: 1,
      worktreeId: "wt_rename",
      branch: "feature/old",
      createdAt: "2026-07-11T00:00:00.000Z",
      profile: "default",
      agent: "claude",
      runtime: "host",
      startupEnvValues: {},
    });

    const sessionName = buildProjectSessionName(repoRoot);
    const runtime = new ProjectRuntime();
    const git = new FakeGitGateway(
      [
        { path: repoRoot, branch: "main", head: "aaa111", detached: false, bare: false },
        // git now reports the NEW branch, while tmux still holds the OLD window name.
        { path: managedPath, branch: "feature/new", head: "bbb222", detached: false, bare: false },
      ],
      new Map([[managedPath, managedGitDir]]),
      new Map([[managedPath, { dirty: false, aheadCount: 0, currentCommit: "bbb222" }]]),
    );
    const tmux = new FakeTmuxGateway([
      fakeWindow({
        sessionName,
        windowName: buildWorktreeWindowName("feature/old"),
        paneCount: 2,
        worktreeId: "wt_rename",
        role: "main",
      }),
      fakeWindow({
        sessionName,
        windowName: buildWorktreeParkingWindowName("feature/old"),
        paneCount: 1,
        worktreeId: "wt_rename",
        role: "parking",
      }),
    ]);

    const service = new ReconciliationService({
      git,
      tmux,
      portProbe: new FakePortProbe(),
      runtime,
      portRegistrations: { list: () => [] },
    });

    await service.reconcile(repoRoot);

    const state = runtime.getWorktree("wt_rename");
    expect(state?.branch).toBe("feature/new");
    // The session must still be considered open — this is the bug.
    expect(state?.session.exists).toBe(true);
    expect(state?.session.paneCount).toBe(2);

    // The window is renamed in place, restoring the wm-<live-branch> invariant.
    expect(tmux.renamed).toContainEqual({
      sessionName,
      windowName: buildWorktreeWindowName("feature/old"),
      newName: buildWorktreeWindowName("feature/new"),
    });
    expect(tmux.renamed).toContainEqual({
      sessionName,
      windowName: buildWorktreeParkingWindowName("feature/old"),
      newName: buildWorktreeParkingWindowName("feature/new"),
    });
    // No window was killed — the original session survives.
    expect(tmux.killedWindows).toEqual([]);
  });

  it("backfills the worktree id anchor onto pre-existing unanchored windows", async () => {
    const repoRoot = "/repo/project";
    const managedPath = "/repo/project/__worktrees/feature-legacy";
    const managedGitDir = await mkdtemp(join(tmpdir(), "webmux-reconcile-legacy-"));
    tempDirs.push(managedGitDir);

    await writeWorktreeMeta(managedGitDir, {
      schemaVersion: 1,
      worktreeId: "wt_legacy",
      branch: "feature/legacy",
      createdAt: "2026-07-11T00:00:00.000Z",
      profile: "default",
      agent: "claude",
      runtime: "host",
      startupEnvValues: {},
    });

    const sessionName = buildProjectSessionName(repoRoot);
    const runtime = new ProjectRuntime();
    const git = new FakeGitGateway(
      [
        { path: repoRoot, branch: "main", head: "aaa111", detached: false, bare: false },
        { path: managedPath, branch: "feature/legacy", head: "bbb222", detached: false, bare: false },
      ],
      new Map([[managedPath, managedGitDir]]),
      new Map([[managedPath, { dirty: false, aheadCount: 0, currentCommit: "bbb222" }]]),
    );
    // Window created before this feature existed: correct name, no anchor.
    const tmux = new FakeTmuxGateway([
      fakeWindow({
        sessionName,
        windowName: buildWorktreeWindowName("feature/legacy"),
        paneCount: 1,
      }),
    ]);

    const service = new ReconciliationService({
      git,
      tmux,
      portProbe: new FakePortProbe(),
      runtime,
      portRegistrations: { list: () => [] },
    });

    await service.reconcile(repoRoot);

    expect(runtime.getWorktree("wt_legacy")?.session.exists).toBe(true);
    expect(tmux.options).toContainEqual({
      sessionName,
      windowName: buildWorktreeWindowName("feature/legacy"),
      option: WM_WORKTREE_ID_OPTION,
      value: "wt_legacy",
    });
    expect(tmux.options).toContainEqual({
      sessionName,
      windowName: buildWorktreeWindowName("feature/legacy"),
      option: WM_WINDOW_ROLE_OPTION,
      value: "main",
    });
    expect(tmux.renamed).toEqual([]);
  });

  it("kills a stale orphan window that squats on the renamed window's target name", async () => {
    const repoRoot = "/repo/project";
    const managedPath = "/repo/project/__worktrees/feature-collide";
    const managedGitDir = await mkdtemp(join(tmpdir(), "webmux-reconcile-collide-"));
    tempDirs.push(managedGitDir);

    await writeWorktreeMeta(managedGitDir, {
      schemaVersion: 1,
      worktreeId: "wt_collide",
      branch: "feature/old",
      createdAt: "2026-07-11T00:00:00.000Z",
      profile: "default",
      agent: "claude",
      runtime: "host",
      startupEnvValues: {},
    });

    const sessionName = buildProjectSessionName(repoRoot);
    const runtime = new ProjectRuntime();
    const git = new FakeGitGateway(
      [
        { path: repoRoot, branch: "main", head: "aaa111", detached: false, bare: false },
        { path: managedPath, branch: "feature/new", head: "bbb222", detached: false, bare: false },
      ],
      new Map([[managedPath, managedGitDir]]),
      new Map([[managedPath, { dirty: false, aheadCount: 0, currentCommit: "bbb222" }]]),
    );
    const tmux = new FakeTmuxGateway([
      fakeWindow({
        sessionName,
        windowName: buildWorktreeWindowName("feature/old"),
        paneCount: 2,
        worktreeId: "wt_collide",
        role: "main",
      }),
      // A dead leftover window already squatting on wm-feature/new, owned by nobody live.
      fakeWindow({
        sessionName,
        windowName: buildWorktreeWindowName("feature/new"),
        paneCount: 1,
        worktreeId: "wt_dead",
        role: "main",
      }),
    ]);

    const service = new ReconciliationService({
      git,
      tmux,
      portProbe: new FakePortProbe(),
      runtime,
      portRegistrations: { list: () => [] },
    });

    await service.reconcile(repoRoot);

    expect(tmux.killedWindows).toContainEqual({
      sessionName,
      windowName: buildWorktreeWindowName("feature/new"),
    });
    expect(tmux.renamed).toContainEqual({
      sessionName,
      windowName: buildWorktreeWindowName("feature/old"),
      newName: buildWorktreeWindowName("feature/new"),
    });
    const state = runtime.getWorktree("wt_collide");
    expect(state?.session.exists).toBe(true);
    expect(state?.session.paneCount).toBe(2);
  });

  it("ignores stale worktree registrations whose directory no longer exists", async () => {
    // Reproduces the ENOENT add-flow crash: a git registration points at a directory
    // that's gone. The service must complete the reconcile, never call git against the
    // stale path, and not surface it in runtime state.
    const repoRoot = "/repo/project";
    const stalePath = "/repo/project/__worktrees/feature-stale-on-disk";
    const livePath = "/repo/project/__worktrees/feature-live";
    const liveGitDir = await mkdtemp(join(tmpdir(), "webmux-reconcile-live-"));
    tempDirs.push(liveGitDir);

    await writeWorktreeMeta(liveGitDir, {
      schemaVersion: 1,
      worktreeId: "wt_live",
      branch: "feature/live",
      createdAt: "2026-05-13T00:00:00.000Z",
      profile: "default",
      agent: "claude",
      runtime: "host",
      startupEnvValues: {},
    });

    const runtime = new ProjectRuntime();
    const mainEntry = { path: repoRoot, branch: "main", head: "aaa111", detached: false, bare: false };
    const liveEntry = { path: livePath, branch: "feature/live", head: "bbb222", detached: false, bare: false };
    const staleEntry = {
      path: stalePath,
      branch: "feature/stale-on-disk",
      head: "ccc333",
      detached: false,
      bare: false,
    };

    const git = new FakeGitGateway(
      [mainEntry, liveEntry, staleEntry],
      new Map([
        [livePath, liveGitDir],
        // No mapping for stalePath — if the service ever calls resolveWorktreeGitDir
        // on it, the fake throws and the test fails.
      ]),
      new Map([[livePath, { dirty: false, aheadCount: 0, currentCommit: "bbb222" }]]),
      [mainEntry, liveEntry], // listLiveWorktrees excludes the stale entry
    );

    const service = new ReconciliationService({
      git,
      tmux: new FakeTmuxGateway([]),
      portProbe: new FakePortProbe(),
      runtime,
      portRegistrations: { list: () => [] },
    });

    await service.reconcile(repoRoot);

    expect(runtime.getWorktree("wt_live")).not.toBeNull();
    expect(runtime.getWorktreeByBranch("feature/stale-on-disk")).toBeNull();
  });

  it("creates synthetic ids for unmanaged worktrees", async () => {
    const repoRoot = "/repo/project";
    const unmanagedPath = "/repo/project/__worktrees/unmanaged";

    const runtime = new ProjectRuntime();
    const git = new FakeGitGateway(
      [
        { path: repoRoot, branch: "main", head: "aaa111", detached: false, bare: false },
        { path: unmanagedPath, branch: "feature/unmanaged", head: "ccc333", detached: false, bare: false },
      ],
      new Map([[unmanagedPath, unmanagedPath]]),
      new Map([[unmanagedPath, { dirty: false, aheadCount: 0, currentCommit: "ccc333" }]]),
    );
    const tmux = new FakeTmuxGateway([]);

    const service = new ReconciliationService({
      git,
      tmux,
      portProbe: new FakePortProbe(),
      runtime,
      portRegistrations: { list: () => [] },
    });

    await service.reconcile(repoRoot);

    const state = runtime.getWorktreeByBranch("feature/unmanaged");
    expect(state).not.toBeNull();
    expect(state?.managed).toBe(false);
    expect(state?.worktreeId).toMatch(/^u-[0-9a-f]{16}$/);
    expect(state?.worktreeId).toBe(makeUnmanagedWorktreeId(`${unmanagedPath}/`));
    expect(state?.worktreeId).not.toBe(makeUnmanagedWorktreeId("/repo/project/__worktrees/other"));
    expect(state?.profile).toBeNull();
    expect(state?.agentName).toBeNull();
    expect(state?.services).toEqual([]);
  });

  it("coalesces concurrent reconcile calls and skips fresh repeats", async () => {
    const repoRoot = "/repo/project";
    const managedPath = "/repo/project/__worktrees/feature-fresh";
    const managedGitDir = await mkdtemp(join(tmpdir(), "webmux-reconcile-fresh-"));
    tempDirs.push(managedGitDir);

    await writeWorktreeMeta(managedGitDir, {
      schemaVersion: 1,
      worktreeId: "wt_fresh",
      branch: "feature/fresh",
      createdAt: "2026-03-06T00:00:00.000Z",
      profile: "default",
      agent: "claude",
      runtime: "host",
      startupEnvValues: {},
    });

    let probeCount = 0;
    const firstProbeReached = deferred();
    const firstProbeRelease = deferred();
    const secondProbeReached = deferred();
    const secondProbeRelease = deferred();
    let nowMs = 10_000;
    const portProbe = new FakePortProbe(new Set([3010]), async () => {
      probeCount += 1;
      if (probeCount === 1) {
        firstProbeReached.resolve();
        await firstProbeRelease.promise;
        return;
      }
      if (probeCount === 2) {
        secondProbeReached.resolve();
        await secondProbeRelease.promise;
        return;
      }
      throw new Error(`unexpected port probe ${probeCount}`);
    });
    const runtime = new ProjectRuntime();
    const git = new FakeGitGateway(
      [
        { path: repoRoot, branch: "main", head: "aaa111", detached: false, bare: false },
        { path: managedPath, branch: "feature/fresh", head: "bbb222", detached: false, bare: false },
      ],
      new Map([[managedPath, managedGitDir]]),
      new Map([[managedPath, { dirty: false, aheadCount: 0, currentCommit: "bbb222" }]]),
    );
    const service = new ReconciliationService(
      {
        git,
        tmux: new FakeTmuxGateway([]),
        portProbe,
        runtime,
        portRegistrations: { list: () => [{ label: "web", port: 3010, keep: false }] },
      },
      {
        freshnessMs: 1000,
        now: () => nowMs,
      },
    );

    const first = service.reconcile(repoRoot);
    const second = service.reconcile(repoRoot);
    await firstProbeReached.promise;

    expect(portProbe.calls).toEqual([3010]);
    firstProbeRelease.resolve();
    await Promise.all([first, second]);
    expect(portProbe.calls).toEqual([3010]);

    await service.reconcile(repoRoot);
    expect(portProbe.calls).toEqual([3010]);

    nowMs += 1001;
    const third = service.reconcile(repoRoot);
    await secondProbeReached.promise;
    expect(portProbe.calls).toEqual([3010, 3010]);
    secondProbeRelease.resolve();
    await third;
  });

  it("runs a forced reconcile again when a pass started before it, so it sees a worktree created meanwhile", async () => {
    const repoRoot = "/repo/project";
    const createdPath = "/repo/project/__worktrees/created";
    const createdGitDir = await mkdtemp(join(tmpdir(), "webmux-reconcile-forced-"));
    tempDirs.push(createdGitDir);
    const worktrees: GitWorktreeEntry[] = [
      { path: repoRoot, branch: "main", head: "aaa111", detached: false, bare: false },
    ];
    const pollListed = deferred();
    const pollRelease = deferred();
    let passes = 0;
    class SlowFirstPassTmux extends FakeTmuxGateway {
      override async listWindows(): Promise<TmuxWindowSummary[]> {
        passes += 1;
        if (passes === 1) {
          pollListed.resolve();
          await pollRelease.promise;
        }
        return await super.listWindows();
      }
    }
    const runtime = new ProjectRuntime();
    const signals: boolean[] = [];
    const service = new ReconciliationService({
      git: new FakeGitGateway(worktrees, new Map([[createdPath, createdGitDir]]), new Map()),
      tmux: new SlowFirstPassTmux([]),
      portProbe: new FakePortProbe(),
      runtime,
      portRegistrations: { list: () => [] },
      onChanged: () => signals.push(runtime.getWorktree("wt_created") !== null),
    });

    const poll = service.reconcile(repoRoot);
    await pollListed.promise;
    await writeWorktreeMeta(createdGitDir, {
      schemaVersion: 1,
      worktreeId: "wt_created",
      branch: "created",
      createdAt: "2026-03-06T00:00:00.000Z",
      profile: "default",
      agent: "claude",
      runtime: "host",
      startupEnvValues: {},
      agentMode: "chat",
    });
    worktrees.push({ path: createdPath, branch: "created", head: "bbb222", detached: false, bare: false });
    const forced = [service.reconcile(repoRoot, { force: true }), service.reconcile(repoRoot, { force: true })];
    pollRelease.resolve();
    await poll;
    await Promise.all(forced);

    expect(runtime.getWorktree("wt_created")?.agentMode).toBe("chat");
    // The two forced calls waited for the poll and then shared one pass.
    expect(passes).toBe(2);
    // Only the forced pass signals, once the runtime holds the change.
    expect(signals).toEqual([true]);
  });

  it("honors a per-call freshness override", async () => {
    const repoRoot = "/repo/project";
    let nowMs = 10_000;
    const portProbe = new FakePortProbe();
    let listCalls = 0;
    class CountingGitGateway extends FakeGitGateway {
      override async listLiveWorktrees(): Promise<GitWorktreeEntry[]> {
        listCalls += 1;
        return await super.listLiveWorktrees();
      }
    }
    const git = new CountingGitGateway(
      [{ path: repoRoot, branch: "main", head: "aaa111", detached: false, bare: false }],
      new Map(),
      new Map(),
    );
    const service = new ReconciliationService(
      {
        git,
        tmux: new FakeTmuxGateway([]),
        portProbe,
        runtime: new ProjectRuntime(),
        portRegistrations: { list: () => [] },
      },
      { freshnessMs: 500, now: () => nowMs },
    );

    await service.reconcile(repoRoot);
    expect(listCalls).toBe(1);

    nowMs += 1_000;
    await service.reconcile(repoRoot, { freshnessMs: 30_000 });
    expect(listCalls).toBe(1);

    await service.reconcile(repoRoot);
    expect(listCalls).toBe(2);

    nowMs += 30_001;
    await service.reconcile(repoRoot, { freshnessMs: 30_000 });
    expect(listCalls).toBe(3);
  });
});
