import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentMode } from "@webmux/api-contract";
import type { CustomAgents, ProjectConfig } from "../domain/config";
import { BunGitGateway, type GitGateway } from "../adapters/git";
import type { LifecycleHookRunner, RunLifecycleHookInput } from "../adapters/hooks";
import type { PortProbe } from "../adapters/port-probe";
import {
  buildProjectSessionName,
  buildWorktreeParkingWindowName,
  buildWorktreeWindowName,
  WM_WINDOW_ROLE_OPTION,
  WM_WORKTREE_ID_OPTION,
  type TmuxBatch,
  type TmuxGateway,
  type TmuxWindowSummary,
} from "../adapters/tmux";
import { getWorktreeStoragePaths, readWorktreeArchiveState, readWorktreeMeta, writeWorktreeMeta } from "../adapters/fs";
import type { DockerGateway, LaunchContainerOpts } from "../adapters/docker";
import type { SessionDiscoveryGateway } from "../adapters/session-discovery";
import type { AutoNameConfig } from "../domain/config";
import { ProjectRuntime } from "../services/project-runtime";
import { ArchiveStateService } from "../services/archive-state-service";
import type { AutoNameGenerator } from "../services/auto-name-service";
import { ReconciliationService } from "../services/reconciliation-service";
import { makeUnmanagedWorktreeId, readWorktreeIdAt } from "../services/worktree-identity";
import {
  buildCreateWorktreeTargets,
  LifecycleError,
  LifecycleService,
  resolveSelectedAgentIds,
  type CreateWorktreeProgress,
  type LifecycleServiceDependencies,
  WorktreeBusyError,
} from "../services/lifecycle-service";
import { PortRegistrationService } from "../services/port-registration-service";
import { WorktreeCreationTracker } from "../services/worktree-creation-service";
import type { PortRegistration } from "../domain/port-registrations";
import { buildWebmuxCliSystemPrompt } from "../services/port-prompt";
import { runFakeBatch } from "./fake-tmux-batch";
import type { WindowPane } from "../domain/worktree-panes";
import { conversationSessionId } from "../domain/model";
import { withAcpSpec } from "./acp-spec-double";

function windowPane(overrides: Partial<WindowPane> & Pick<WindowPane, "paneId">): WindowPane {
  return {
    windowId: "@1",
    index: 0,
    left: 0,
    top: 0,
    width: 100,
    height: 40,
    label: null,
    command: null,
    dead: false,
    exitStatus: null,
    pid: 100,
    ...overrides,
  };
}

function run(args: string[], cwd: string): string {
  const result = Bun.spawnSync(args, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const stderr = new TextDecoder().decode(result.stderr).trim();
    throw new Error(`${args.join(" ")} failed: ${stderr || `exit ${result.exitCode}`}`);
  }

  return new TextDecoder().decode(result.stdout).trim();
}

class FakeTmuxGateway implements TmuxGateway {
  private readonly windows = new Map<string, TmuxWindowSummary>();
  readonly createdWindows: Array<{ sessionName: string; windowName: string; cwd: string; command?: string }> = [];
  readonly commands: Array<{ target: string; command: string }> = [];
  readonly swaps: Array<{ source: string; destination: string }> = [];
  readonly killedPanes: string[] = [];
  /** The target each resolved pane id was read from. */
  readonly paneIdTargets = new Map<string, string>();
  private paneCounter = 0;

  // Each resolution yields a fresh id so a code path that reads the same slot twice gets two
  // different values — surfacing any double-read where a single captured id is expected.
  async getPaneId(target: string): Promise<string> {
    const paneId = `%pane-${this.paneCounter++}`;
    this.paneIdTargets.set(paneId, target);
    return paneId;
  }

  async createParkedPane(opts: {
    sessionName: string;
    parkingWindow: string;
    cwd: string;
    command: string;
    worktreeId: string;
  }): Promise<string> {
    const window = this.windows.get(this.key(opts.sessionName, opts.parkingWindow));
    if (window) {
      window.paneCount += 1;
    } else {
      this.windows.set(this.key(opts.sessionName, opts.parkingWindow), {
        sessionName: opts.sessionName,
        windowName: opts.parkingWindow,
        paneCount: 1,
        worktreeId: opts.worktreeId,
        role: "parking",
      });
    }
    return `%parked-${this.paneCounter++}`;
  }

  async swapPanes(source: string, destination: string): Promise<void> {
    this.swaps.push({ source, destination });
  }

  async killPane(target: string): Promise<void> {
    this.killedPanes.push(target);
  }

  async batch(build: (tmux: TmuxBatch) => void): Promise<void> {
    await runFakeBatch(this, build);
  }

  async ensureServer(): Promise<void> {}

  async ensureSession(_sessionName: string, _cwd: string): Promise<void> {}

  async hasWindow(sessionName: string, windowName: string): Promise<boolean> {
    return this.windows.has(this.key(sessionName, windowName));
  }

  async killWindow(sessionName: string, windowName: string): Promise<void> {
    this.windows.delete(this.key(sessionName, windowName));
  }

  async renameWindow(sessionName: string, windowName: string, newName: string): Promise<void> {
    const window = this.windows.get(this.key(sessionName, windowName));
    if (!window) return;
    this.windows.delete(this.key(sessionName, windowName));
    window.windowName = newName;
    this.windows.set(this.key(sessionName, newName), window);
  }

  async createWindow(opts: { sessionName: string; windowName: string; cwd: string; command?: string }): Promise<void> {
    this.createdWindows.push({ ...opts });
    this.windows.set(this.key(opts.sessionName, opts.windowName), {
      sessionName: opts.sessionName,
      windowName: opts.windowName,
      paneCount: 1,
      worktreeId: null,
      role: null,
    });
  }

  async splitWindow(opts: {
    target: string;
    split: "right" | "bottom";
    sizePct?: number;
    cwd: string;
    command?: string;
  }): Promise<void> {
    const paneSeparatorIndex = opts.target.lastIndexOf(".");
    const sessionWindow = paneSeparatorIndex >= 0 ? opts.target.slice(0, paneSeparatorIndex) : opts.target;
    if (!sessionWindow) return;
    const window = this.windows.get(sessionWindow);
    if (!window) return;
    window.paneCount += 1;
  }

  async setWindowOption(sessionName: string, windowName: string, option: string, value: string): Promise<void> {
    const window = this.windows.get(this.key(sessionName, windowName));
    if (!window) return;
    if (option === WM_WORKTREE_ID_OPTION) window.worktreeId = value;
    if (option === WM_WINDOW_ROLE_OPTION) window.role = value === "parking" ? "parking" : "main";
  }

  async setPaneOption(): Promise<void> {}

  async runCommand(target: string, command: string): Promise<void> {
    this.commands.push({ target, command });
  }

  async selectPane(_target: string): Promise<void> {}

  /** When set, `listWindows` fails with it. */
  listWindowsError: Error | null = null;

  async listWindows(): Promise<TmuxWindowSummary[]> {
    if (this.listWindowsError) throw this.listWindowsError;
    return this.snapshotWindows();
  }

  snapshotWindows(): TmuxWindowSummary[] {
    return [...this.windows.values()].map((window) => ({ ...window }));
  }

  private key(sessionName: string, windowName: string): string {
    return `${sessionName}:${windowName}`;
  }
}

class FakeDockerGateway implements DockerGateway {
  readonly launched: LaunchContainerOpts[] = [];
  readonly removed: string[] = [];

  async launchContainer(opts: LaunchContainerOpts): Promise<string> {
    this.launched.push({
      ...opts,
      runtimeEnv: { ...opts.runtimeEnv },
    });
    return `wm-${opts.branch}-container`;
  }

  async removeContainer(branch: string): Promise<void> {
    this.removed.push(branch);
  }
}

class FakePortProbe implements PortProbe {
  async isListening(): Promise<boolean> {
    return false;
  }
}

class FakeHookRunner implements LifecycleHookRunner {
  readonly calls: RunLifecycleHookInput[] = [];

  constructor(private readonly onRun?: (input: RunLifecycleHookInput) => void | Promise<void>) {}

  async run(input: RunLifecycleHookInput): Promise<void> {
    this.calls.push({
      ...input,
      env: { ...input.env },
    });
    await this.onRun?.(input);
  }
}

/** The branch a progress event is about; naming events have none yet. */
function progressBranch(progress: CreateWorktreeProgress): string {
  return progress.phase === "naming_branch" ? "(naming)" : progress.branch;
}

class FakeAutoNameService implements AutoNameGenerator {
  readonly calls: Array<{ config: AutoNameConfig; task: string }> = [];

  constructor(
    private readonly branch = "generated-branch",
    private readonly onGenerate?: () => void,
  ) {}

  async generateBranchName(config: AutoNameConfig, task: string): Promise<string> {
    this.calls.push({
      config: { ...config },
      task,
    });
    this.onGenerate?.();
    return this.branch;
  }
}

class AheadTrackingGitGateway extends BunGitGateway {
  constructor(private readonly branches: Set<string>) {
    super();
  }

  async countUnsavedCommits(cwd: string, baseBranches: string[]): Promise<number> {
    for (const branch of this.branches) {
      if (cwd.endsWith(branch)) return 2;
    }
    return await super.countUnsavedCommits(cwd, baseBranches);
  }
}

const TEST_CONFIG: ProjectConfig = {
  name: "Project",
  workspace: {
    mainBranch: "main",
    worktreeRoot: "__worktrees",
    defaultAgent: "claude",
    autoPull: { enabled: false, intervalSeconds: 300 },
    ide: "cursor",
  },
  profiles: {
    default: {
      runtime: "host",
      envPassthrough: [],
      panes: [
        { id: "agent", kind: "agent", focus: true },
        { id: "shell", kind: "shell", split: "right", sizePct: 25 },
      ],
    },
    sandbox: {
      runtime: "docker",
      image: "sandbox-image",
      envPassthrough: [],
      panes: [{ id: "agent", kind: "agent", focus: true }],
    },
  },
  startupEnvs: {
    FEATURE_FLAG: true,
  },
  integrations: {
    github: { linkedRepos: [], autoRemoveOnMerge: false },
    linear: { enabled: true, autoCreateWorktrees: false },
  },
  lifecycleHooks: {
    postCreate: "scripts/post-create.sh",
    preRemove: "scripts/pre-remove.sh",
  },
  autoName: null,
  oneshot: { systemPrompt: "be autonomous" },
};

const NO_DEFAULT_PROFILE_CONFIG: ProjectConfig = {
  ...TEST_CONFIG,
  profiles: {
    slim: {
      runtime: "host",
      envPassthrough: [],
      panes: [{ id: "agent", kind: "agent", focus: true }],
    },
    full: {
      runtime: "host",
      envPassthrough: [],
      panes: [
        { id: "agent", kind: "agent", focus: true },
        { id: "shell", kind: "shell", split: "right", sizePct: 25 },
      ],
    },
  },
};

const SWITCHABLE_PROFILE_CONFIG: ProjectConfig = {
  ...TEST_CONFIG,
  profiles: {
    ...TEST_CONFIG.profiles,
    full: {
      runtime: "host",
      envPassthrough: [],
      panes: [
        { id: "agent", kind: "agent", focus: true },
        { id: "backend", kind: "command", split: "right", command: "bun run dev" },
      ],
    },
  },
};

const AUTO_NAME_CONFIG: ProjectConfig = {
  ...TEST_CONFIG,
  autoName: { provider: "claude", systemPrompt: "Generate a branch name" },
};

/** Lifecycle callbacks feeding a real tracker, as the runtime wires them. */
function trackerCallbacks(tracker: WorktreeCreationTracker): {
  onProgress: (progress: CreateWorktreeProgress) => void;
  onFinished: (worktreeId: string) => void;
} {
  return {
    onProgress: (progress) => tracker.set(progress),
    onFinished: (worktreeId) => {
      tracker.clear(worktreeId);
    },
  };
}

function makeLifecycleService(
  repoRoot: string,
  tmux: FakeTmuxGateway,
  runtime: ProjectRuntime,
  docker: DockerGateway = new FakeDockerGateway(),
  hooks: LifecycleHookRunner = new FakeHookRunner(),
  config: ProjectConfig = TEST_CONFIG,
  git: GitGateway = new BunGitGateway(),
  autoName: AutoNameGenerator = new FakeAutoNameService(),
  createCallbacks: {
    onProgress?: (progress: CreateWorktreeProgress) => void | Promise<void>;
    onFinished?: (worktreeId: string) => void | Promise<void>;
  } = {},
  sessionDiscovery: SessionDiscoveryGateway = { listSessionIds: async () => [] },
  controlBaseUrl = "http://127.0.0.1:5111/api/projects/webmux",
  portRegistrations: LifecycleServiceDependencies["portRegistrations"] = { releaseWorktree: () => {} },
  customAgents: CustomAgents = {},
  hasMergedPr: LifecycleServiceDependencies["hasMergedPr"] = () => false,
  overrides: Partial<LifecycleServiceDependencies> = {},
): LifecycleService {
  const reconciliation = new ReconciliationService({
    git,
    tmux,
    portProbe: new FakePortProbe(),
    runtime,
    portRegistrations: { list: () => [] },
  });

  return new LifecycleService({
    projectRoot: repoRoot,
    controlBaseUrl,
    getControlToken: async () => "secret-token",
    config,
    customAgents: { list: () => customAgents },
    globalSettings: { get: () => ({ defaultAgentMode: "terminal" }) },
    archiveState: new ArchiveStateService(git.resolveWorktreeGitDir(repoRoot)),
    git,
    tmux,
    sessionDiscovery,
    docker,
    reconciliation,
    portRegistrations,
    hasMergedPr,
    resetAgentLifecycle: (worktreeId) => runtime.resetAgentLifecycle(worktreeId),
    hooks,
    autoName,
    agentPanes: { listPanes: async () => null, splitLeftEdgePane: async () => "%agent" },
    isAgentRunning: () => false,
    terminatePaneJob: async () => true,
    onCreateProgress: createCallbacks.onProgress,
    onCreateFinished: createCallbacks.onFinished,
    ...overrides,
  });
}

/** The id the lifecycle service addresses the worktree checked out on `branch` by. */
async function worktreeIdOf(repoRoot: string, branch: string): Promise<string> {
  const git = new BunGitGateway();
  const entry = (await git.listWorktrees(repoRoot)).find((candidate) => candidate.branch === branch);
  if (!entry) throw new Error(`No worktree for ${branch}`);
  return await readWorktreeIdAt(git, entry.path);
}

/** The system prompt file a fresh launch wrote for `branch`, and its path. */
async function systemPromptOf(repoRoot: string, branch: string): Promise<{ path: string; text: string }> {
  const git = new BunGitGateway();
  const entry = (await git.listWorktrees(repoRoot)).find((candidate) => candidate.branch === branch);
  if (!entry) throw new Error(`No worktree for ${branch}`);
  const path = getWorktreeStoragePaths(await git.resolveWorktreeGitDir(entry.path)).systemPromptPath;
  return { path, text: await Bun.file(path).text() };
}

describe("LifecycleService", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function initRepo(): Promise<string> {
    const repoRoot = await mkdtemp(join(tmpdir(), "webmux-lifecycle-"));
    tempDirs.push(repoRoot);

    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);
    run(["git", "update-ref", "refs/remotes/origin/main", "HEAD"], repoRoot);
    await mkdir(join(repoRoot, "__worktrees"), { recursive: true });

    return repoRoot;
  }

  it("builds original and agent-prefixed targets from selected agents", () => {
    expect(buildCreateWorktreeTargets("feature/search", [{ agent: "claude" }])).toEqual([
      { branch: "feature/search", agent: "claude" },
    ]);
    expect(
      buildCreateWorktreeTargets("feature/search", [{ agent: "claude" }, { agent: "codex" }, { agent: "gemini" }]),
    ).toEqual([
      { branch: "claude-feature/search", agent: "claude" },
      { branch: "codex-feature/search", agent: "codex" },
      { branch: "gemini-feature/search", agent: "gemini" },
    ]);
  });

  it("resolves the selected agents the same way the create path does", () => {
    expect(resolveSelectedAgentIds({ agents: [] }, "claude")).toEqual(["claude"]);
    expect(resolveSelectedAgentIds({ agents: [], agent: "codex" }, "claude")).toEqual(["codex"]);
    expect(resolveSelectedAgentIds({}, "claude")).toEqual(["claude"]);
    expect(resolveSelectedAgentIds({ agents: [" codex ", "codex"] }, "claude")).toEqual(["codex"]);
    expect(resolveSelectedAgentIds({ agents: ["claude", " codex"] }, "claude")).toEqual(["claude", "codex"]);
    expect(() => resolveSelectedAgentIds({ agents: [" "] }, "claude")).toThrow("At least one agent must be selected");
    // A duplicated single agent targets the unprefixed branch, so the busy check must see it too.
    const agents = resolveSelectedAgentIds({ agents: ["codex", "codex"] }, "claude");
    expect(
      buildCreateWorktreeTargets(
        "feature/search",
        agents.map((agent) => ({ agent })),
      ).map((target) => target.branch),
    ).toEqual(["feature/search"]);
  });

  it("creates a managed host worktree with metadata, env files, and tmux layout", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const hooks = new FakeHookRunner(() => {
      expect(tmux.snapshotWindows()).toEqual([]);
    });
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), hooks);

    const created = await lifecycle.createWorktree({
      branch: "feature/search",
      prompt: "fix the search flow",
      envOverrides: { CUSTOM_TOKEN: "abc123" },
    });

    const worktreePath = join(repoRoot, "__worktrees", "feature", "search");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);
    const meta = await readWorktreeMeta(gitDir);
    const paths = getWorktreeStoragePaths(gitDir);
    const runtimeEnvText = await Bun.file(paths.runtimeEnvPath).text();
    const controlEnvText = await Bun.file(paths.controlEnvPath).text();

    expect(created.branch).toBe("feature/search");
    expect(meta?.worktreeId).toBe(created.worktreeId);
    expect(meta?.baseBranch).toBe("main");
    expect(meta?.startupEnvValues).toEqual({
      FEATURE_FLAG: "true",
      CUSTOM_TOKEN: "abc123",
    });
    expect(runtimeEnvText).toContain("WEBMUX_WORKTREE_PATH=");
    expect(runtimeEnvText).toContain("CUSTOM_TOKEN=abc123");
    expect(controlEnvText).toContain("WEBMUX_CONTROL_URL=http://127.0.0.1:5111/api/projects/webmux/runtime/events");
    expect(hooks.calls).toEqual([
      expect.objectContaining({
        name: "postCreate",
        command: "scripts/post-create.sh",
        cwd: worktreePath,
        env: expect.objectContaining({
          CUSTOM_TOKEN: "abc123",
          FEATURE_FLAG: "true",
          WEBMUX_BRANCH: "feature/search",
          WEBMUX_PROFILE: "default",
          WEBMUX_RUNTIME: "host",
          WEBMUX_WORKTREE_PATH: worktreePath,
        }),
      }),
    ]);

    expect(await tmux.listWindows()).toEqual([
      {
        sessionName: buildProjectSessionName(repoRoot),
        windowName: buildWorktreeWindowName("feature/search"),
        paneCount: 2,
        worktreeId: expect.any(String),
        role: "main",
      },
    ]);

    const state = runtime.getWorktreeByBranch("feature/search");
    expect(state?.session.exists).toBe(true);
    expect(state?.session.paneCount).toBe(2);
  });

  it("creates one managed worktree per selected agent from one task branch", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);
    const git = new BunGitGateway();

    const created = await lifecycle.createWorktrees({
      branch: "feature/search",
      prompt: "fix the search flow",
      agents: ["claude", "codex"],
    });

    const claudeBranch = "claude-feature/search";
    const codexBranch = "codex-feature/search";
    const claudePath = join(repoRoot, "__worktrees", "claude-feature", "search");
    const codexPath = join(repoRoot, "__worktrees", "codex-feature", "search");
    const claudeMeta = await readWorktreeMeta(await git.resolveWorktreeGitDir(claudePath));
    const codexMeta = await readWorktreeMeta(await git.resolveWorktreeGitDir(codexPath));

    expect(created).toEqual({
      worktrees: [
        { branch: claudeBranch, worktreeId: claudeMeta?.worktreeId ?? "" },
        { branch: codexBranch, worktreeId: codexMeta?.worktreeId ?? "" },
      ],
    });
    expect(created.worktrees.every((worktree) => worktree.worktreeId.length > 0)).toBe(true);
    expect(claudeMeta?.agent).toBe("claude");
    expect(codexMeta?.agent).toBe("codex");
    expect(claudeMeta?.baseBranch).toBe("main");
    expect(codexMeta?.baseBranch).toBe("main");
    expect(runtime.getWorktreeByBranch(claudeBranch)?.session.exists).toBe(true);
    expect(runtime.getWorktreeByBranch(codexBranch)?.session.exists).toBe(true);
    expect((await tmux.listWindows()).map((window) => window.windowName).sort()).toEqual([
      buildWorktreeWindowName(claudeBranch),
      buildWorktreeWindowName(codexBranch),
    ]);
  });

  it("gives the primary worktree the id the caller chose, and generates the others", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const lifecycle = makeLifecycleService(repoRoot, new FakeTmuxGateway(), runtime);
    const chosenId = "0c8f7e2a-1b3d-4c5e-9f60-7a8b9c0d1e2f";

    const created = await lifecycle.createWorktrees({
      branch: "feature/chosen",
      agents: ["claude", "codex"],
      worktreeId: chosenId,
    });

    expect(created.worktrees[0].worktreeId).toBe(chosenId);
    expect(runtime.getWorktreeByBranch("claude-feature/chosen")?.worktreeId).toBe(chosenId);
    expect(created.worktrees[1].worktreeId).not.toBe(chosenId);
    expect(runtime.getWorktreeByBranch("codex-feature/chosen")?.worktreeId).toBe(created.worktrees[1].worktreeId);
  });

  it("rolls back the first paired worktree when the second branch cannot be created", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const reportedIds = new Set<string>();
    const finishedIds = new Set<string>();
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      TEST_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService(),
      {
        onProgress: (progress) => {
          reportedIds.add(progress.worktreeId);
        },
        onFinished: (worktreeId) => {
          finishedIds.add(worktreeId);
        },
      },
    );
    const git = new BunGitGateway();

    run(["git", "branch", "codex-feature/search", "main"], repoRoot);

    await expect(
      lifecycle.createWorktrees({
        branch: "feature/search",
        agents: ["claude", "codex"],
      }),
    ).rejects.toThrow("Branch already exists: codex-feature/search");

    expect(run(["git", "branch", "--list", "codex-feature/search"], repoRoot)).toContain("codex-feature/search");
    expect((await git.listWorktrees(repoRoot)).some((entry) => entry.branch === "claude-feature/search")).toBe(false);
    expect(runtime.getWorktreeByBranch("claude-feature/search")).toBeNull();
    expect(
      await tmux.hasWindow(buildProjectSessionName(repoRoot), buildWorktreeWindowName("claude-feature/search")),
    ).toBe(false);
    expect(reportedIds.size).toBeGreaterThan(0);
    expect(finishedIds).toEqual(reportedIds);
  });

  it("rejects invalid multi-agent selections", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);

    await expect(
      lifecycle.createWorktrees({
        branch: "main",
        mode: "existing",
        agents: ["claude", "codex"],
      }),
    ).rejects.toThrow("Creating multiple agents is only supported for new worktrees");

    await expect(
      lifecycle.createWorktrees({
        branch: "feature/search",
        agents: ["", "   "],
      }),
    ).rejects.toThrow("At least one agent must be selected");

    await expect(
      lifecycle.createWorktrees({
        branch: "feature/search",
        agents: ["missing"],
      }),
    ).rejects.toThrow("Unknown agent: missing");
  });

  it("refreshes runtime env after postCreate so system prompts see .env.local values", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const databaseUrl = "postgres://postgres:changeme@127.0.0.1:5432/windmill_feature_prompt?sslmode=disable";
    const hooks = new FakeHookRunner(async (input) => {
      await Bun.write(join(input.cwd, ".env.local"), `DATABASE_URL=${databaseUrl}\n`);
    });
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), hooks, {
      ...TEST_CONFIG,
      profiles: {
        ...TEST_CONFIG.profiles,
        default: {
          ...TEST_CONFIG.profiles.default,
          systemPrompt: "Database: ${DATABASE_URL}",
        },
      },
    });

    await lifecycle.createWorktree({
      branch: "feature/prompt-env",
    });

    const worktreePath = join(repoRoot, "__worktrees", "feature", "prompt-env");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);
    const runtimeEnvText = await Bun.file(getWorktreeStoragePaths(gitDir).runtimeEnvPath).text();
    const agentCommand = tmux.commands.find(
      ({ target }) =>
        target === `${buildProjectSessionName(repoRoot)}:${buildWorktreeWindowName("feature/prompt-env")}.0`,
    )?.command;

    const systemPrompt = await systemPromptOf(repoRoot, "feature/prompt-env");

    expect(runtimeEnvText).toContain(databaseUrl);
    expect(systemPrompt.text).toContain(`Database: ${databaseUrl}`);
    expect(agentCommand).toContain(systemPrompt.path);
    expect(agentCommand).not.toContain("Database:");
  });

  it("injects the webmux pane instructions into fresh host agent launches", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({
      branch: "feature/tmux-pane-context",
    });

    const agentCommand = tmux.commands.find(
      ({ target }) =>
        target === `${buildProjectSessionName(repoRoot)}:${buildWorktreeWindowName("feature/tmux-pane-context")}.0`,
    )?.command;

    const { path, text } = await systemPromptOf(repoRoot, "feature/tmux-pane-context");

    expect(agentCommand).toContain(path);
    expect(text).toBe(buildWebmuxCliSystemPrompt());
  });

  it("appends the oneshot system prompt to fresh launches when source is oneshot", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), new FakeHookRunner(), {
      ...TEST_CONFIG,
      profiles: {
        ...TEST_CONFIG.profiles,
        default: {
          ...TEST_CONFIG.profiles.default,
          systemPrompt: "base profile prompt",
        },
      },
      oneshot: { systemPrompt: "complete the task autonomously" },
    });

    await lifecycle.createWorktree({
      branch: "feature/oneshot-prompt",
      source: "oneshot",
    });

    const { text } = await systemPromptOf(repoRoot, "feature/oneshot-prompt");

    expect(text).toBe(
      ["base profile prompt", buildWebmuxCliSystemPrompt(), "complete the task autonomously"].join("\n\n"),
    );
  });

  it("does not append the oneshot system prompt for ui-sourced worktrees", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), new FakeHookRunner(), {
      ...TEST_CONFIG,
      profiles: {
        ...TEST_CONFIG.profiles,
        default: {
          ...TEST_CONFIG.profiles.default,
          systemPrompt: "base profile prompt",
        },
      },
      oneshot: { systemPrompt: "complete the task autonomously" },
    });

    await lifecycle.createWorktree({
      branch: "feature/ui-prompt",
    });

    const { text } = await systemPromptOf(repoRoot, "feature/ui-prompt");

    expect(text).toBe(["base profile prompt", buildWebmuxCliSystemPrompt()].join("\n\n"));
  });

  it("launches custom agents through interpolated command templates", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      TEST_CONFIG,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        gemini: {
          label: "Gemini CLI",
          startCommand:
            'gemini --task "${PROMPT}" --cwd "${WORKTREE_PATH}" --repo "${REPO_PATH}" --branch "${BRANCH}" --profile "${PROFILE}"',
          resumeCommand: 'gemini resume --branch "${BRANCH}"',
        },
      },
    );

    await lifecycle.createWorktree({
      branch: "feature/custom-agent",
      prompt: "fix the search flow",
      agent: "gemini",
    });

    const agentCommand = tmux.commands.at(-1)?.command;
    const meta = await readWorktreeMeta(
      await new BunGitGateway().resolveWorktreeGitDir(join(repoRoot, "__worktrees", "feature", "custom-agent")),
    );

    expect(meta?.agent).toBe("gemini");
    expect(agentCommand).toContain("export WEBMUX_AGENT_PROMPT='fix the search flow'");
    expect(agentCommand).toContain(`export WEBMUX_AGENT_REPO_PATH='${repoRoot}'`);
    expect(agentCommand).toContain(
      'gemini --task "$WEBMUX_AGENT_PROMPT" --cwd "$WEBMUX_AGENT_WORKTREE_PATH" --repo "$WEBMUX_AGENT_REPO_PATH" --branch "$WEBMUX_AGENT_BRANCH" --profile "$WEBMUX_AGENT_PROFILE"',
    );

    tmux.commands.length = 0;
    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature/custom-agent"));
    await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature/custom-agent"));

    const reopenCommand = tmux.commands.at(-1)?.command;
    expect(reopenCommand).toContain('gemini resume --branch "$WEBMUX_AGENT_BRANCH"');
  });

  it("reopens custom agents without resume support in fresh mode", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      {
        ...TEST_CONFIG,
        profiles: {
          ...TEST_CONFIG.profiles,
          default: {
            ...TEST_CONFIG.profiles.default,
            systemPrompt: "Database: ${FEATURE_FLAG}",
          },
        },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        gemini: {
          label: "Gemini CLI",
          startCommand: 'gemini --system "${SYSTEM_PROMPT}" --task "${PROMPT}" --branch "${BRANCH}"',
        },
      },
    );

    await lifecycle.createWorktree({
      branch: "feature/custom-fresh-reopen",
      prompt: "fix the search flow",
      agent: "gemini",
    });

    tmux.commands.length = 0;
    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature/custom-fresh-reopen"));
    await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature/custom-fresh-reopen"));

    const reopenCommand = tmux.commands.at(-1)?.command;
    expect(reopenCommand).toContain(
      'gemini --system "$WEBMUX_AGENT_SYSTEM_PROMPT" --task "$WEBMUX_AGENT_PROMPT" --branch "$WEBMUX_AGENT_BRANCH"',
    );
    const { path, text } = await systemPromptOf(repoRoot, "feature/custom-fresh-reopen");
    expect(reopenCommand).toContain(path);
    expect(text).toContain("Database: ");
    expect(reopenCommand).not.toContain("gemini resume");
  });

  it("reinstalls Claude runtime hooks after postCreate rewrites settings.local.json", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const additionalDirectory = "../windmill-ee-private__worktrees/hook-settings";
    const hooks = new FakeHookRunner(async (input) => {
      const claudeDir = join(input.cwd, ".claude");
      await mkdir(claudeDir, { recursive: true });
      await Bun.write(
        join(claudeDir, "settings.local.json"),
        `${JSON.stringify(
          {
            permissions: {
              additionalDirectories: [additionalDirectory],
            },
          },
          null,
          2,
        )}\n`,
      );
    });
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), hooks);

    await lifecycle.createWorktree({
      branch: "feature/hook-settings",
    });

    const settingsText = await Bun.file(
      join(repoRoot, "__worktrees", "feature", "hook-settings", ".claude", "settings.local.json"),
    ).text();

    expect(settingsText).toContain(additionalDirectory);
    expect(settingsText).toContain("webmux-agentctl");
    expect(settingsText).toContain("claude-user-prompt-submit");
    expect(settingsText).toContain("status-changed --lifecycle idle");
  });

  it("creates a managed worktree under an absolute worktree root", async () => {
    const repoRoot = await initRepo();
    const absoluteWorktreeRoot = await mkdtemp(join(tmpdir(), "webmux-absolute-worktrees-"));
    tempDirs.push(absoluteWorktreeRoot);
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), new FakeHookRunner(), {
      ...TEST_CONFIG,
      workspace: {
        ...TEST_CONFIG.workspace,
        worktreeRoot: absoluteWorktreeRoot,
      },
    });

    await lifecycle.createWorktree({ branch: "feature/absolute-root" });

    const worktreePath = join(absoluteWorktreeRoot, "feature", "absolute-root");
    const worktrees = await new BunGitGateway().listWorktrees(repoRoot);

    expect(worktrees.some((entry) => entry.branch === "feature/absolute-root" && entry.path === worktreePath)).toBe(
      true,
    );
    expect(await Bun.file(join(worktreePath, "README.md")).exists()).toBe(true);
  });

  it("creates a managed worktree for an existing local branch", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);

    run(["git", "checkout", "-b", "feature-follow"], repoRoot);
    run(["git", "checkout", "main"], repoRoot);

    const created = await lifecycle.createWorktree({
      mode: "existing",
      branch: "feature-follow",
    });

    const worktreePath = join(repoRoot, "__worktrees", "feature-follow");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);

    expect(created.branch).toBe("feature-follow");
    expect(
      (await new BunGitGateway().listWorktrees(repoRoot)).some(
        (entry) => entry.branch === "feature-follow" && entry.path === worktreePath,
      ),
    ).toBe(true);
    expect((await readWorktreeMeta(gitDir))?.branch).toBe("feature-follow");
    expect(run(["git", "branch", "--show-current"], worktreePath)).toBe("feature-follow");
  });

  it("lists available branches excluding branches already checked out", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);
    const git = new BunGitGateway();

    run(["git", "branch", "feature-available", "main"], repoRoot);
    run(["git", "branch", "feature-in-use", "main"], repoRoot);
    await git.createWorktree({
      repoRoot,
      worktreePath: join(repoRoot, "__worktrees", "feature-in-use"),
      branch: "feature-in-use",
      mode: "existing",
    });

    expect(await lifecycle.listAvailableBranches()).toEqual([{ name: "feature-available" }]);
  });

  it("lists local branches by default and includes remote branches when requested", async () => {
    const repoRoot = await initRepo();
    const remoteRoot = await mkdtemp(join(tmpdir(), "webmux-lifecycle-remote-"));
    const cloneRoot = await mkdtemp(join(tmpdir(), "webmux-lifecycle-clone-"));
    tempDirs.push(remoteRoot, cloneRoot);

    run(["git", "init", "--bare"], remoteRoot);
    run(["git", "symbolic-ref", "HEAD", "refs/heads/main"], remoteRoot);
    run(["git", "remote", "add", "origin", remoteRoot], repoRoot);
    run(["git", "push", "-u", "origin", "main"], repoRoot);

    run(["git", "clone", remoteRoot, cloneRoot], repoRoot);
    run(["git", "config", "user.name", "Remote User"], cloneRoot);
    run(["git", "config", "user.email", "remote@example.com"], cloneRoot);
    run(["git", "checkout", "-b", "feature-remote-only"], cloneRoot);
    await Bun.write(join(cloneRoot, "remote.txt"), "remote branch\n");
    run(["git", "add", "remote.txt"], cloneRoot);
    run(["git", "commit", "-m", "remote branch"], cloneRoot);
    run(["git", "push", "-u", "origin", "feature-remote-only"], cloneRoot);

    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);
    const git = new BunGitGateway();

    run(["git", "branch", "feature-local-only", "main"], repoRoot);
    run(["git", "branch", "feature-in-use", "main"], repoRoot);
    await git.createWorktree({
      repoRoot,
      worktreePath: join(repoRoot, "__worktrees", "feature-in-use"),
      branch: "feature-in-use",
      mode: "existing",
    });

    expect(await lifecycle.listAvailableBranches()).toEqual([{ name: "feature-local-only" }]);

    expect(await lifecycle.listAvailableBranches({ includeRemote: true })).toEqual([
      { name: "feature-local-only" },
      { name: "feature-remote-only" },
    ]);
  });

  it("creates a managed worktree from an existing remote-only branch", async () => {
    const repoRoot = await initRepo();
    const remoteRoot = await mkdtemp(join(tmpdir(), "webmux-lifecycle-remote-existing-"));
    const cloneRoot = await mkdtemp(join(tmpdir(), "webmux-lifecycle-clone-existing-"));
    tempDirs.push(remoteRoot, cloneRoot);

    run(["git", "init", "--bare"], remoteRoot);
    run(["git", "symbolic-ref", "HEAD", "refs/heads/main"], remoteRoot);
    run(["git", "remote", "add", "origin", remoteRoot], repoRoot);
    run(["git", "push", "-u", "origin", "main"], repoRoot);

    run(["git", "clone", remoteRoot, cloneRoot], repoRoot);
    run(["git", "config", "user.name", "Remote User"], cloneRoot);
    run(["git", "config", "user.email", "remote@example.com"], cloneRoot);
    run(["git", "checkout", "-b", "feature-remote-existing"], cloneRoot);
    await Bun.write(join(cloneRoot, "remote.txt"), "remote branch\n");
    run(["git", "add", "remote.txt"], cloneRoot);
    run(["git", "commit", "-m", "remote branch"], cloneRoot);
    run(["git", "push", "-u", "origin", "feature-remote-existing"], cloneRoot);

    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);

    const created = await lifecycle.createWorktree({
      mode: "existing",
      branch: "feature-remote-existing",
    });

    const worktreePath = join(repoRoot, "__worktrees", "feature-remote-existing");
    expect(created.branch).toBe("feature-remote-existing");
    expect(
      (await new BunGitGateway().listWorktrees(repoRoot)).some(
        (entry) => entry.branch === "feature-remote-existing" && entry.path === worktreePath,
      ),
    ).toBe(true);
    expect(run(["git", "branch", "--show-current"], worktreePath)).toBe("feature-remote-existing");
    expect(run(["git", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], worktreePath)).toBe(
      "origin/feature-remote-existing",
    );
  });

  it("removes the temporary local branch when remote-only worktree creation fails", async () => {
    const repoRoot = await initRepo();
    const remoteRoot = await mkdtemp(join(tmpdir(), "webmux-lifecycle-remote-rollback-"));
    const cloneRoot = await mkdtemp(join(tmpdir(), "webmux-lifecycle-clone-rollback-"));
    tempDirs.push(remoteRoot, cloneRoot);

    run(["git", "init", "--bare"], remoteRoot);
    run(["git", "symbolic-ref", "HEAD", "refs/heads/main"], remoteRoot);
    run(["git", "remote", "add", "origin", remoteRoot], repoRoot);
    run(["git", "push", "-u", "origin", "main"], repoRoot);

    run(["git", "clone", remoteRoot, cloneRoot], repoRoot);
    run(["git", "config", "user.name", "Remote User"], cloneRoot);
    run(["git", "config", "user.email", "remote@example.com"], cloneRoot);
    run(["git", "checkout", "-b", "feature-remote-rollback"], cloneRoot);
    await Bun.write(join(cloneRoot, "remote.txt"), "remote branch\n");
    run(["git", "add", "remote.txt"], cloneRoot);
    run(["git", "commit", "-m", "remote branch"], cloneRoot);
    run(["git", "push", "-u", "origin", "feature-remote-rollback"], cloneRoot);

    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const hooks = new FakeHookRunner(() => {
      throw new Error("post-create failed");
    });
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), hooks);

    await expect(
      lifecycle.createWorktree({
        mode: "existing",
        branch: "feature-remote-rollback",
      }),
    ).rejects.toThrow("post-create failed");

    const worktreePath = join(repoRoot, "__worktrees", "feature-remote-rollback");
    expect((await new BunGitGateway().listWorktrees(repoRoot)).some((entry) => entry.path === worktreePath)).toBe(
      false,
    );
    expect(run(["git", "branch", "--list", "feature-remote-rollback"], repoRoot)).toBe("");
    expect(run(["git", "branch", "--remotes", "--list", "origin/feature-remote-rollback"], repoRoot)).toContain(
      "origin/feature-remote-rollback",
    );
  });

  it("keeps an existing branch when creation fails after the worktree is created", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const hooks = new FakeHookRunner(() => {
      throw new Error("post-create failed");
    });
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), hooks);

    run(["git", "checkout", "-b", "feature-existing-rollback"], repoRoot);
    run(["git", "checkout", "main"], repoRoot);

    await expect(
      lifecycle.createWorktree({
        mode: "existing",
        branch: "feature-existing-rollback",
      }),
    ).rejects.toThrow("post-create failed");

    const worktreePath = join(repoRoot, "__worktrees", "feature-existing-rollback");

    expect((await new BunGitGateway().listWorktrees(repoRoot)).some((entry) => entry.path === worktreePath)).toBe(
      false,
    );
    expect(run(["git", "branch", "--list", "feature-existing-rollback"], repoRoot)).toContain(
      "feature-existing-rollback",
    );
  });

  it("opens an unmanaged worktree by initializing metadata and rebuilding tmux layout", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const git = new BunGitGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);
    const worktreePath = join(repoRoot, "__worktrees", "feature-open");

    await git.createWorktree({
      repoRoot,
      worktreePath,
      branch: "feature-open",
      mode: "new",
      baseBranch: "main",
    });

    const opened = await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature-open"));
    const gitDir = await git.resolveWorktreeGitDir(worktreePath);
    const meta = await readWorktreeMeta(gitDir);

    expect(opened.branch).toBe("feature-open");
    expect(meta).not.toBeNull();
    expect(meta?.branch).toBe("feature-open");
    expect((await tmux.listWindows())[0]?.windowName).toBe(buildWorktreeWindowName("feature-open"));
    expect(tmux.commands[0]?.command).toContain("claude");
    expect(tmux.commands[0]?.command).not.toContain("--continue");
    expect(runtime.getWorktreeByBranch("feature-open")?.worktreeId).toBe(opened.worktreeId);
  });

  it("keeps the unmanaged worktree id when opening adopts the worktree", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const git = new BunGitGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);
    const worktreePath = join(repoRoot, "__worktrees", "feature-adopt");

    await git.createWorktree({
      repoRoot,
      worktreePath,
      branch: "feature-adopt",
      mode: "new",
      baseBranch: "main",
    });
    await new ReconciliationService({
      git,
      tmux,
      portProbe: new FakePortProbe(),
      runtime,
      portRegistrations: { list: () => [] },
    }).reconcile(repoRoot);
    const unmanagedId = makeUnmanagedWorktreeId(worktreePath);
    expect(runtime.getWorktreeByBranch("feature-adopt")?.worktreeId).toBe(unmanagedId);

    const opened = await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature-adopt"));
    const meta = await readWorktreeMeta(await git.resolveWorktreeGitDir(worktreePath));

    expect(opened.worktreeId).toBe(unmanagedId);
    expect(meta?.worktreeId).toBe(unmanagedId);
    expect(runtime.getWorktreeByBranch("feature-adopt")?.worktreeId).toBe(unmanagedId);
  });

  it("creates a managed worktree from an explicit base branch", async () => {
    const repoRoot = await initRepo();
    run(["git", "checkout", "-b", "release/base"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# release base\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "release base"], repoRoot);
    run(["git", "checkout", "main"], repoRoot);

    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({
      branch: "feature/from-release",
      baseBranch: "release/base",
    });

    const worktreePath = join(repoRoot, "__worktrees", "feature", "from-release");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);

    expect((await readWorktreeMeta(gitDir))?.baseBranch).toBe("release/base");
    expect(await Bun.file(join(worktreePath, "README.md")).text()).toBe("# release base\n");
  });

  it("rejects invalid base branch names before creating a worktree", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);
    const worktreePath = join(repoRoot, "__worktrees", "feature", "invalid-base");

    try {
      await lifecycle.createWorktree({
        branch: "feature/invalid-base",
        baseBranch: "release base",
      });
      throw new Error("expected createWorktree to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(LifecycleError);
      if (!(error instanceof LifecycleError)) throw error;
      expect(error.message).toBe("Invalid base branch name");
      expect(error.status).toBe(400);
    }

    expect((await new BunGitGateway().listWorktrees(repoRoot)).some((entry) => entry.path === worktreePath)).toBe(
      false,
    );
    expect(await tmux.listWindows()).toEqual([]);
  });

  it("rejects self-referencing base branches before creating a worktree", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);
    const worktreePath = join(repoRoot, "__worktrees", "feature", "loop");

    try {
      await lifecycle.createWorktree({
        branch: "feature/loop",
        baseBranch: "feature/loop",
      });
      throw new Error("expected createWorktree to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(LifecycleError);
      if (!(error instanceof LifecycleError)) throw error;
      expect(error.message).toBe("Base branch must differ from branch name");
      expect(error.status).toBe(400);
    }

    expect((await new BunGitGateway().listWorktrees(repoRoot)).some((entry) => entry.path === worktreePath)).toBe(
      false,
    );
    expect(await tmux.listWindows()).toEqual([]);
  });

  it("reopens a managed claude worktree with claude continue and the system prompt", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), new FakeHookRunner(), {
      ...TEST_CONFIG,
      profiles: {
        ...TEST_CONFIG.profiles,
        default: {
          ...TEST_CONFIG.profiles.default,
          systemPrompt: "Database: ${FEATURE_FLAG}",
        },
      },
    });

    await lifecycle.createWorktree({
      branch: "feature-continue",
      prompt: "fix the tests",
    });

    tmux.commands.length = 0;
    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature-continue"));
    await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature-continue"));

    const agentCommand = tmux.commands.at(-1)?.command;

    const { path, text } = await systemPromptOf(repoRoot, "feature-continue");
    expect(agentCommand).toContain(`claude --continue --append-system-prompt "$(cat '${path}')"`);
    expect(text).toContain("Database:");
    expect(text).toContain("webmux");
    expect(agentCommand).not.toContain("fix the tests");
  });

  it("resets the agent status left by the previous agent when reopening a worktree", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({ branch: "feature-reset-status" });
    const worktreeId = await worktreeIdOf(repoRoot, "feature-reset-status");
    runtime.applyEvent({ type: "agent_status_changed", worktreeId, lifecycle: "running" });

    await lifecycle.closeWorktree(worktreeId);
    await lifecycle.openWorktree(worktreeId);

    expect(runtime.getWorktree(worktreeId)?.agent.lifecycle).toBe("closed");
  });

  it("reopens a managed codex worktree with codex resume --last and the developer instructions", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), new FakeHookRunner(), {
      ...TEST_CONFIG,
      workspace: {
        ...TEST_CONFIG.workspace,
        defaultAgent: "codex",
      },
      profiles: {
        ...TEST_CONFIG.profiles,
        default: {
          ...TEST_CONFIG.profiles.default,
          yolo: true,
          systemPrompt: "Database: ${FEATURE_FLAG}",
        },
      },
    });

    await lifecycle.createWorktree({
      branch: "feature-codex-resume",
      prompt: "ship the fix",
    });

    tmux.commands.length = 0;
    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature-codex-resume"));
    await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature-codex-resume"));

    const agentCommand = tmux.commands.at(-1)?.command;

    const { path, text } = await systemPromptOf(repoRoot, "feature-codex-resume");
    expect(agentCommand).toContain(
      `codex --enable hooks --yolo -c developer_instructions="$(cat '${path}')" resume --last`,
    );
    expect(text).toContain("Database:");
    expect(agentCommand).not.toContain("ship the fix");
  });

  it("forwards an explicit follow-up prompt through openWorktree to claude --continue", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({
      branch: "feature-follow-up",
      prompt: "initial task",
    });

    tmux.commands.length = 0;
    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature-follow-up"));
    await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature-follow-up"), { prompt: "now do the follow-up" });

    const agentCommand = tmux.commands.at(-1)?.command;

    expect(agentCommand).toContain("claude");
    expect(agentCommand).toContain("--continue");
    expect(agentCommand).toContain("now do the follow-up");
    // The original creation prompt must NOT replay even though a different
    // follow-up is supplied (defense-in-depth from PR #116).
    expect(agentCommand).not.toContain("initial task");
  });

  it("reopens a stale managed codex terminal from its saved app-server thread", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), new FakeHookRunner(), {
      ...TEST_CONFIG,
      workspace: {
        ...TEST_CONFIG.workspace,
        defaultAgent: "codex",
      },
      profiles: {
        ...TEST_CONFIG.profiles,
        default: {
          ...TEST_CONFIG.profiles.default,
          yolo: true,
        },
      },
    });

    await lifecycle.createWorktree({
      branch: "feature-codex-open-refresh",
      prompt: "ship the fix",
    });

    const worktreePath = join(repoRoot, "__worktrees", "feature-codex-open-refresh");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);
    const meta = await readWorktreeMeta(gitDir);
    if (!meta) throw new Error("Expected worktree metadata");
    await writeWorktreeMeta(gitDir, {
      ...meta,
      agentTerminalStale: true,
      conversation: {
        provider: "codexAppServer",
        conversationId: "thread-open-refresh",
        threadId: "thread-open-refresh",
        cwd: worktreePath,
        lastSeenAt: "2026-04-15T10:00:00.000Z",
      },
    });

    tmux.commands.length = 0;
    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature-codex-open-refresh"));
    await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature-codex-open-refresh"));

    const agentCommand = tmux.commands.at(-1)?.command;
    expect(agentCommand).toMatch(
      /codex --enable hooks --yolo -c developer_instructions="\$\(cat '[^']+system-prompt\.md'\)" resume 'thread-open-refresh'/,
    );
    expect(agentCommand).not.toContain("resume --last");

    const refreshedMeta = await readWorktreeMeta(gitDir);
    expect(refreshedMeta?.agentTerminalStale).toBe(false);
    expect(runtime.getWorktreeByBranch("feature-codex-open-refresh")?.agentTerminalStale).toBe(false);
  });

  it("refreshes a managed codex terminal from its saved app-server thread", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), new FakeHookRunner(), {
      ...TEST_CONFIG,
      workspace: {
        ...TEST_CONFIG.workspace,
        defaultAgent: "codex",
      },
      profiles: {
        ...TEST_CONFIG.profiles,
        default: {
          ...TEST_CONFIG.profiles.default,
          yolo: true,
        },
      },
    });

    await lifecycle.createWorktree({
      branch: "feature-codex-refresh",
      prompt: "ship the fix",
    });

    const worktreePath = join(repoRoot, "__worktrees", "feature-codex-refresh");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);
    const meta = await readWorktreeMeta(gitDir);
    if (!meta) throw new Error("Expected worktree metadata");
    await writeWorktreeMeta(gitDir, {
      ...meta,
      agentTerminalStale: true,
      conversation: {
        provider: "codexAppServer",
        conversationId: "thread-refresh",
        threadId: "thread-refresh",
        cwd: worktreePath,
        lastSeenAt: "2026-04-15T10:00:00.000Z",
      },
    });

    tmux.commands.length = 0;
    await lifecycle.refreshAgentTerminal(await worktreeIdOf(repoRoot, "feature-codex-refresh"));

    const agentCommand = tmux.commands.at(-1)?.command;
    expect(agentCommand).toMatch(
      /codex --enable hooks --yolo -c developer_instructions="\$\(cat '[^']+system-prompt\.md'\)" resume 'thread-refresh'/,
    );
    expect(agentCommand).not.toContain("resume --last");

    const refreshedMeta = await readWorktreeMeta(gitDir);
    expect(refreshedMeta?.agentTerminalStale).toBe(false);
    expect(runtime.getWorktreeByBranch("feature-codex-refresh")?.agentTerminalStale).toBe(false);
  });

  it("refreshes a managed claude terminal from its saved session", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), new FakeHookRunner(), {
      ...TEST_CONFIG,
      profiles: {
        ...TEST_CONFIG.profiles,
        default: {
          ...TEST_CONFIG.profiles.default,
          yolo: true,
        },
      },
    });

    await lifecycle.createWorktree({
      branch: "feature-claude-refresh",
      prompt: "ship the fix",
    });

    const worktreePath = join(repoRoot, "__worktrees", "feature-claude-refresh");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);
    const meta = await readWorktreeMeta(gitDir);
    if (!meta) throw new Error("Expected worktree metadata");
    await writeWorktreeMeta(gitDir, {
      ...meta,
      agentTerminalStale: true,
      conversation: {
        provider: "claudeCode",
        conversationId: "session-refresh",
        sessionId: "session-refresh",
        cwd: worktreePath,
        lastSeenAt: "2026-04-15T10:00:00.000Z",
      },
    });

    tmux.commands.length = 0;
    await lifecycle.refreshAgentTerminal(await worktreeIdOf(repoRoot, "feature-claude-refresh"));

    const agentCommand = tmux.commands.at(-1)?.command;
    expect(agentCommand).toContain("claude --dangerously-skip-permissions --resume 'session-refresh'");
    expect(agentCommand).not.toContain("--continue");

    const refreshedMeta = await readWorktreeMeta(gitDir);
    expect(refreshedMeta?.agentTerminalStale).toBe(false);
    expect(runtime.getWorktreeByBranch("feature-claude-refresh")?.agentTerminalStale).toBe(false);
  });

  it("closes the tmux window without removing the worktree or branch", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({ branch: "feature-close" });
    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature-close"));

    expect(await tmux.listWindows()).toEqual([]);
    expect((await new BunGitGateway().listWorktrees(repoRoot)).some((entry) => entry.branch === "feature-close")).toBe(
      true,
    );
    expect(run(["git", "branch", "--list", "feature-close"], repoRoot)).toContain("feature-close");
    expect(runtime.getWorktreeByBranch("feature-close")?.session.exists).toBe(false);
  });

  it("closes a worktree before archiving it", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({ branch: "feature-archive" });
    await lifecycle.setWorktreeArchived(await worktreeIdOf(repoRoot, "feature-archive"), true);

    expect(await tmux.listWindows()).toEqual([]);
    expect(runtime.getWorktreeByBranch("feature-archive")?.session.exists).toBe(false);

    const archiveState = await readWorktreeArchiveState(join(repoRoot, ".git"));

    expect(archiveState.entries).toHaveLength(1);
    expect(archiveState.entries[0]?.path).toBe(join(repoRoot, "__worktrees", "feature-archive"));
  });

  it("addresses a worktree by its id after its branch is renamed", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);
    const { worktreeId } = await lifecycle.createWorktree({ branch: "feature-before-rename" });
    const worktreePath = join(repoRoot, "__worktrees", "feature-before-rename");
    run(["git", "branch", "-m", "feature-after-rename"], worktreePath);

    expect((await tmux.listWindows()).map((window) => window.worktreeId)).toContain(worktreeId);
    await lifecycle.closeWorktree(worktreeId);
    await lifecycle.setWorktreeLabel(worktreeId, "Renamed");

    expect(await tmux.listWindows()).toEqual([]);
    expect((await readWorktreeMeta(await new BunGitGateway().resolveWorktreeGitDir(worktreePath)))?.label).toBe(
      "Renamed",
    );
    expect(runtime.getWorktree(worktreeId)?.branch).toBe("feature-after-rename");
    expect(runtime.getWorktree(worktreeId)?.session.exists).toBe(false);
    await expect(lifecycle.closeWorktree("no-such-id")).rejects.toMatchObject({
      status: 404,
      message: "Worktree not found: no-such-id",
    });
  });

  it("kills a worktree's windows on remove after its branch is renamed", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);
    const { worktreeId } = await lifecycle.createWorktree({ branch: "feature-remove-before-rename" });
    const worktreePath = join(repoRoot, "__worktrees", "feature-remove-before-rename");
    run(["git", "branch", "-m", "feature-remove-after-rename"], worktreePath);
    expect((await tmux.listWindows()).map((window) => window.worktreeId)).toContain(worktreeId);

    await lifecycle.removeWorktree(worktreeId);

    expect(await tmux.listWindows()).toEqual([]);
  });

  it("updates and clears a worktree label in metadata and runtime state", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);

    const worktreePath = join(repoRoot, "__worktrees", "feature-label");
    await lifecycle.createWorktree({ branch: "feature-label" });
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);
    const paths = getWorktreeStoragePaths(gitDir);
    await Bun.write(paths.runtimeEnvPath, "runtime-marker\n");
    await Bun.write(paths.controlEnvPath, "control-marker\n");
    const labeled = await lifecycle.setWorktreeLabel(
      await worktreeIdOf(repoRoot, "feature-label"),
      "  Search ranking  ",
    );

    expect(labeled).toEqual({ label: "Search ranking" });
    expect((await readWorktreeMeta(gitDir))?.label).toBe("Search ranking");
    expect(runtime.getWorktreeByBranch("feature-label")?.label).toBe("Search ranking");
    expect(await Bun.file(paths.runtimeEnvPath).text()).toBe("runtime-marker\n");
    expect(await Bun.file(paths.controlEnvPath).text()).toBe("control-marker\n");

    const cleared = await lifecycle.setWorktreeLabel(await worktreeIdOf(repoRoot, "feature-label"), "");

    expect(cleared).toEqual({ label: null });
    expect((await readWorktreeMeta(gitDir))?.label).toBeUndefined();
    expect(runtime.getWorktreeByBranch("feature-label")?.label).toBeNull();
    expect(await Bun.file(paths.runtimeEnvPath).text()).toBe("runtime-marker\n");
    expect(await Bun.file(paths.controlEnvPath).text()).toBe("control-marker\n");
  });

  it("rejects labeling unmanaged worktrees without creating metadata", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);
    const git = new BunGitGateway();
    const worktreePath = join(repoRoot, "__worktrees", "feature-unmanaged-label");

    await git.createWorktree({
      repoRoot,
      worktreePath,
      branch: "feature-unmanaged-label",
      mode: "new",
      baseBranch: "main",
    });
    const gitDir = await git.resolveWorktreeGitDir(worktreePath);
    const paths = getWorktreeStoragePaths(gitDir);

    await expect(
      lifecycle.setWorktreeLabel(await worktreeIdOf(repoRoot, "feature-unmanaged-label"), "Search ranking"),
    ).rejects.toMatchObject({
      status: 409,
      message: "Worktree feature-unmanaged-label has no managed metadata to label",
    });
    expect(await Bun.file(paths.metaPath).exists()).toBe(false);
    expect(await Bun.file(paths.runtimeEnvPath).exists()).toBe(false);
    expect(await Bun.file(paths.controlEnvPath).exists()).toBe(false);
  });

  it("rebuilds an open worktree session with the panes of the profile it switches to", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      SWITCHABLE_PROFILE_CONFIG,
    );

    await lifecycle.createWorktree({ branch: "feature-profile", profile: "default" });
    tmux.commands.length = 0;

    const result = await lifecycle.setWorktreeProfile(await worktreeIdOf(repoRoot, "feature-profile"), "full");

    expect(result).toEqual({ profile: "full", restarted: true });

    const worktreePath = join(repoRoot, "__worktrees", "feature-profile");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);
    const meta = await readWorktreeMeta(gitDir);
    expect(meta?.profile).toBe("full");
    expect(meta?.runtime).toBe("host");
    expect(runtime.getWorktreeByBranch("feature-profile")?.profile).toBe("full");

    expect(await tmux.listWindows()).toEqual([
      {
        sessionName: buildProjectSessionName(repoRoot),
        windowName: buildWorktreeWindowName("feature-profile"),
        worktreeId: expect.any(String),
        role: "main",
        paneCount: 2,
      },
    ]);
    expect(tmux.commands.map((entry) => entry.command)).toContainEqual("bun run dev");
    expect(tmux.commands[0]?.command).toContain("claude");
  });

  it("keeps a closed worktree closed and applies the new profile on the next open", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      SWITCHABLE_PROFILE_CONFIG,
    );

    await lifecycle.createWorktree({ branch: "feature-profile-closed", profile: "default" });
    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature-profile-closed"));

    const result = await lifecycle.setWorktreeProfile(await worktreeIdOf(repoRoot, "feature-profile-closed"), "full");

    expect(result).toEqual({ profile: "full", restarted: false });
    expect(await tmux.listWindows()).toEqual([]);

    tmux.commands.length = 0;
    await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature-profile-closed"));

    expect((await tmux.listWindows())[0]?.paneCount).toBe(2);
    expect(tmux.commands.map((entry) => entry.command)).toContainEqual("bun run dev");
  });

  it("tears down the container when a worktree leaves its docker profile", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const docker = new FakeDockerGateway();
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      docker,
      new FakeHookRunner(),
      SWITCHABLE_PROFILE_CONFIG,
    );

    await lifecycle.createWorktree({ branch: "feature-profile-docker", profile: "sandbox" });

    const result = await lifecycle.setWorktreeProfile(await worktreeIdOf(repoRoot, "feature-profile-docker"), "full");

    expect(result).toEqual({ profile: "full", restarted: true });
    expect(docker.removed).toEqual(["feature-profile-docker"]);
    expect(docker.launched).toHaveLength(1);

    const worktreePath = join(repoRoot, "__worktrees", "feature-profile-docker");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);
    expect((await readWorktreeMeta(gitDir))?.runtime).toBe("host");
    const controlEnvText = await Bun.file(getWorktreeStoragePaths(gitDir).controlEnvPath).text();
    expect(controlEnvText).toContain("WEBMUX_CONTROL_URL=http://127.0.0.1:5111/api/projects/webmux/runtime/events");
  });

  it("leaves the session untouched when the profile is unchanged", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      SWITCHABLE_PROFILE_CONFIG,
    );

    await lifecycle.createWorktree({ branch: "feature-profile-same", profile: "default" });
    tmux.commands.length = 0;
    tmux.createdWindows.length = 0;

    const result = await lifecycle.setWorktreeProfile(await worktreeIdOf(repoRoot, "feature-profile-same"), "default");

    expect(result).toEqual({ profile: "default", restarted: false });
    expect(tmux.createdWindows).toEqual([]);
    expect(tmux.commands).toEqual([]);
  });

  it("rejects switching to an unknown profile", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({ branch: "feature-profile-unknown" });

    await expect(
      lifecycle.setWorktreeProfile(await worktreeIdOf(repoRoot, "feature-profile-unknown"), "nope"),
    ).rejects.toMatchObject({ status: 400, message: "Unknown profile: nope" });

    const worktreePath = join(repoRoot, "__worktrees", "feature-profile-unknown");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);
    expect((await readWorktreeMeta(gitDir))?.profile).toBe("default");
  });

  it("creates a managed docker worktree through the container runtime path", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const docker = new FakeDockerGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, docker);

    const created = await lifecycle.createWorktree({
      branch: "feature-sandbox",
      profile: "sandbox",
    });

    expect(created.branch).toBe("feature-sandbox");
    expect(docker.launched).toHaveLength(1);
    expect(docker.launched[0]?.branch).toBe("feature-sandbox");
    expect(docker.launched[0]?.runtimeEnv.WEBMUX_RUNTIME).toBe("docker");

    const worktreePath = join(repoRoot, "__worktrees", "feature-sandbox");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);
    const controlEnvText = await Bun.file(getWorktreeStoragePaths(gitDir).controlEnvPath).text();

    expect(await tmux.listWindows()).toEqual([
      {
        sessionName: buildProjectSessionName(repoRoot),
        windowName: buildWorktreeWindowName("feature-sandbox"),
        paneCount: 1,
        worktreeId: expect.any(String),
        role: "main",
      },
    ]);

    expect(controlEnvText).toContain("WEBMUX_CONTROL_URL=http://127.0.0.1:5111/api/projects/webmux/runtime/events");

    const state = runtime.getWorktreeByBranch("feature-sandbox");
    expect(state?.agent.runtime).toBe("docker");
    expect(state?.session.exists).toBe(true);
  });

  it("launches a docker profile that sets no image (the default image is used)", async () => {
    const repoRoot = await initRepo();
    const tmux = new FakeTmuxGateway();
    const docker = new FakeDockerGateway();
    const { image: _image, ...sandboxWithoutImage } = TEST_CONFIG.profiles.sandbox!;
    const lifecycle = makeLifecycleService(repoRoot, tmux, new ProjectRuntime(), docker, new FakeHookRunner(), {
      ...TEST_CONFIG,
      profiles: { ...TEST_CONFIG.profiles, sandbox: sandboxWithoutImage },
    });

    await lifecycle.createWorktree({ branch: "feature-sandbox-default-image", profile: "sandbox" });

    expect(docker.launched).toHaveLength(1);
    expect(docker.launched[0]?.sandboxConfig.image).toBeUndefined();
    expect(tmux.createdWindows[0]?.command).toContain("docker exec -it");
  });

  it("starts one-pane docker agent sessions without nesting docker exec inside the container shell", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const docker = new FakeDockerGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, docker);

    await lifecycle.createWorktree({
      branch: "feature-sandbox-agent",
      profile: "sandbox",
    });

    const windowCommand = tmux.createdWindows[0]?.command;
    const agentCommand = tmux.commands[0]?.command;

    expect(windowCommand).toContain("docker exec -it");
    expect(windowCommand).toContain("wm-feature-sandbox-agent-container");
    expect(agentCommand).toContain("claude");
    expect(agentCommand).not.toContain("docker exec");
  });

  it("injects the webmux pane instructions into docker agent launches", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const docker = new FakeDockerGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, docker, new FakeHookRunner(), {
      ...TEST_CONFIG,
      profiles: {
        ...TEST_CONFIG.profiles,
        sandbox: {
          ...TEST_CONFIG.profiles.sandbox,
          panes: [
            { id: "agent", kind: "agent", focus: true },
            { id: "logs", kind: "shell", split: "right" },
          ],
        },
      },
    });

    await lifecycle.createWorktree({
      branch: "feature-sandbox-pane-context",
      profile: "sandbox",
    });

    const agentCommand = tmux.commands.find(
      ({ target }) =>
        target === `${buildProjectSessionName(repoRoot)}:${buildWorktreeWindowName("feature-sandbox-pane-context")}.0`,
    )?.command;

    const { path, text } = await systemPromptOf(repoRoot, "feature-sandbox-pane-context");

    expect(agentCommand).toContain(path);
    expect(text).toBe(buildWebmuxCliSystemPrompt());
  });

  it("refreshes docker control env with the loopback callback when reopening", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const docker = new FakeDockerGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, docker);

    await lifecycle.createWorktree({
      branch: "feature-sandbox-reopen",
      profile: "sandbox",
    });

    const worktreePath = join(repoRoot, "__worktrees", "feature-sandbox-reopen");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);
    const paths = getWorktreeStoragePaths(gitDir);
    const staleControlEnvText = (await Bun.file(paths.controlEnvPath).text()).replace(
      "http://127.0.0.1:5111/api/projects/webmux/runtime/events",
      "http://host.docker.internal:5111/api/projects/webmux/runtime/events",
    );
    await Bun.write(paths.controlEnvPath, staleControlEnvText);

    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature-sandbox-reopen"));
    await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature-sandbox-reopen"));

    const refreshedControlEnvText = await Bun.file(paths.controlEnvPath).text();

    expect(refreshedControlEnvText).toContain(
      "WEBMUX_CONTROL_URL=http://127.0.0.1:5111/api/projects/webmux/runtime/events",
    );
  });

  it("reports backend creation phases in order until the worktree is ready", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const phases: string[] = [];
    const activeIds = new Set<string>();
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      TEST_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService(),
      {
        onProgress: (progress) => {
          activeIds.add(progress.worktreeId);
          phases.push(`${progressBranch(progress)}:${progress.phase}`);
        },
        onFinished: (worktreeId) => {
          activeIds.delete(worktreeId);
          phases.push("finished");
        },
      },
    );

    await lifecycle.createWorktree({ branch: "feature/progress" });

    expect(phases).toEqual([
      "feature/progress:creating_worktree",
      "feature/progress:running_post_create_hook",
      "feature/progress:preparing_runtime",
      "feature/progress:starting_session",
      "feature/progress:reconciling",
      "finished",
    ]);
    expect(activeIds.size).toBe(0);
  });

  it("clears creation progress when the first phase callback fails", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const reportedIds: string[] = [];
    const finishedIds: string[] = [];
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      TEST_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService(),
      {
        onProgress: (progress) => {
          reportedIds.push(progress.worktreeId);
          if (progress.phase === "creating_worktree") {
            throw new Error("progress failed");
          }
        },
        onFinished: (worktreeId) => {
          finishedIds.push(worktreeId);
        },
      },
    );

    await expect(lifecycle.createWorktree({ branch: "feature/progress-failure" })).rejects.toThrow("progress failed");
    expect(finishedIds).toEqual(reportedIds);
  });

  it("uses auto_name to generate the branch when the prompt is present and no branch was provided", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const autoName = new FakeAutoNameService("fix-login-flow");
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      {
        ...TEST_CONFIG,
        autoName: {
          provider: "claude" as const,
          systemPrompt: "Generate a branch name",
        },
      },
      new BunGitGateway(),
      autoName,
    );

    const created = await lifecycle.createWorktree({
      prompt: "Fix the login flow for OAuth redirects",
    });

    expect(created.branch).toBe("fix-login-flow");
    expect(autoName.calls).toEqual([
      {
        config: {
          provider: "claude",
          systemPrompt: "Generate a branch name",
        },
        task: "Fix the login flow for OAuth redirects",
      },
    ]);
  });

  it("uses auto_name once when creating paired worktrees without an explicit branch", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const autoName = new FakeAutoNameService("fix-login-flow");
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      {
        ...TEST_CONFIG,
        autoName: {
          provider: "claude" as const,
          systemPrompt: "Generate a branch name",
        },
      },
      new BunGitGateway(),
      autoName,
    );

    const created = await lifecycle.createWorktrees({
      prompt: "Fix the login flow for OAuth redirects",
      agents: ["claude", "codex"],
    });

    expect(created.worktrees).toEqual([
      {
        branch: "claude-fix-login-flow",
        worktreeId: runtime.getWorktreeByBranch("claude-fix-login-flow")?.worktreeId ?? "",
      },
      {
        branch: "codex-fix-login-flow",
        worktreeId: runtime.getWorktreeByBranch("codex-fix-login-flow")?.worktreeId ?? "",
      },
    ]);
    expect(autoName.calls).toEqual([
      {
        config: {
          provider: "claude",
          systemPrompt: "Generate a branch name",
        },
        task: "Fix the login flow for OAuth redirects",
      },
    ]);
  });

  it("reports naming_branch before auto-naming, under the id the worktree's meta ends up with", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const events: string[] = [];
    const reportedIds = new Set<string>();
    const finishedIds: string[] = [];
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      AUTO_NAME_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService("fix-login-flow", () => events.push("auto-name")),
      {
        onProgress: (progress) => {
          reportedIds.add(progress.worktreeId);
          events.push(`${progressBranch(progress)}:${progress.phase}`);
        },
        onFinished: (worktreeId) => {
          finishedIds.push(worktreeId);
        },
      },
    );

    const created = await lifecycle.createWorktree({ prompt: "Fix the login flow" });

    const meta = await readWorktreeMeta(
      await new BunGitGateway().resolveWorktreeGitDir(join(repoRoot, "__worktrees", "fix-login-flow")),
    );
    expect(events.slice(0, 3)).toEqual(["(naming):naming_branch", "auto-name", "fix-login-flow:creating_worktree"]);
    expect([...reportedIds]).toEqual([created.worktreeId]);
    expect(finishedIds).toEqual([created.worktreeId]);
    expect(meta?.worktreeId).toBe(created.worktreeId);
    expect(runtime.getWorktreeByBranch("fix-login-flow")?.worktreeId).toBe(created.worktreeId);
  });

  it("reports naming_branch for every agent while their shared branch is named", async () => {
    const repoRoot = await initRepo();
    const tracker = new WorktreeCreationTracker();
    let pendingWhileNaming: string[] = [];
    const lifecycle = makeLifecycleService(
      repoRoot,
      new FakeTmuxGateway(),
      new ProjectRuntime(),
      new FakeDockerGateway(),
      new FakeHookRunner(),
      AUTO_NAME_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService("fix-login-flow", () => {
        pendingWhileNaming = tracker.listPending().map((pending) => `${pending.agentName}:${pending.profile}`);
      }),
      trackerCallbacks(tracker),
    );

    await lifecycle.createWorktrees({ prompt: "Fix the login flow", agents: ["claude", "codex"] });

    expect(pendingWhileNaming).toEqual(["claude:default", "codex:default"]);
    expect(tracker.listPending()).toEqual([]);
    expect(tracker.list()).toEqual([]);
  });

  it("moves every agent from naming to a creating row with its branch once the branch is named", async () => {
    const repoRoot = await initRepo();
    const tracker = new WorktreeCreationTracker();
    const pendingWhileFirstCreates: string[][] = [];
    const creatingWhileFirstCreates: string[][] = [];
    const lifecycle = makeLifecycleService(
      repoRoot,
      new FakeTmuxGateway(),
      new ProjectRuntime(),
      new FakeDockerGateway(),
      new FakeHookRunner(),
      AUTO_NAME_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService("fix-login-flow"),
      {
        onProgress: (progress) => {
          tracker.set(progress);
          if (progress.agent === "claude" && progress.phase === "starting_session") {
            pendingWhileFirstCreates.push(tracker.listPending().map((pending) => pending.agentName));
            creatingWhileFirstCreates.push(
              tracker.list().map((creating) => `${creating.agentName}:${creating.branch}`),
            );
          }
        },
        onFinished: (worktreeId) => {
          tracker.clear(worktreeId);
        },
      },
    );

    await lifecycle.createWorktrees({ prompt: "Fix the login flow", agents: ["claude", "codex"] });

    expect(pendingWhileFirstCreates).toEqual([[]]);
    expect(creatingWhileFirstCreates).toEqual([["claude:claude-fix-login-flow", "codex:codex-fix-login-flow"]]);
    expect(tracker.list()).toEqual([]);
  });

  it("does not report naming_branch when the branch is given", async () => {
    const repoRoot = await initRepo();
    const phases: string[] = [];
    const lifecycle = makeLifecycleService(
      repoRoot,
      new FakeTmuxGateway(),
      new ProjectRuntime(),
      new FakeDockerGateway(),
      new FakeHookRunner(),
      AUTO_NAME_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService(),
      {
        onProgress: (progress) => {
          phases.push(progress.phase);
        },
      },
    );

    await lifecycle.createWorktree({ branch: "feature/given", prompt: "Fix the login flow" });

    expect(phases).not.toContain("naming_branch");
  });

  it("falls back to a generated branch name when auto-naming fails", async () => {
    const repoRoot = await initRepo();
    const tracker = new WorktreeCreationTracker();
    const finishedIds: string[] = [];
    const reportedIds: string[] = [];
    const lifecycle = makeLifecycleService(
      repoRoot,
      new FakeTmuxGateway(),
      new ProjectRuntime(),
      new FakeDockerGateway(),
      new FakeHookRunner(),
      AUTO_NAME_CONFIG,
      new BunGitGateway(),
      {
        generateBranchName: async () => {
          throw new Error("auto-name exploded");
        },
      },
      {
        onProgress: (progress) => {
          reportedIds.push(progress.worktreeId);
          tracker.set(progress);
        },
        onFinished: (worktreeId) => {
          finishedIds.push(worktreeId);
          tracker.clear(worktreeId);
        },
      },
    );

    const result = await lifecycle.createWorktrees({ prompt: "Fix the login flow", agents: ["claude", "codex"] });
    expect(result.worktrees).toHaveLength(2);
    const worktreeIds = [...new Set(reportedIds)];
    expect(worktreeIds).toHaveLength(2);
    expect(finishedIds).toEqual(worktreeIds);
    expect(tracker.listPending()).toEqual([]);
  });

  it.each([
    ["the named branch already exists", "existing", "Branch already exists: existing"],
    ["the name is not a valid branch", "bad..name", "Invalid branch name: bad..name"],
  ])("clears the naming entry when %s", async (_case, generated, message) => {
    const repoRoot = await initRepo();
    run(["git", "branch", "existing"], repoRoot);
    const tracker = new WorktreeCreationTracker();
    const lifecycle = makeLifecycleService(
      repoRoot,
      new FakeTmuxGateway(),
      new ProjectRuntime(),
      new FakeDockerGateway(),
      new FakeHookRunner(),
      AUTO_NAME_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService(generated),
      trackerCallbacks(tracker),
    );

    await expect(lifecycle.createWorktree({ prompt: "Fix the login flow" })).rejects.toThrow(message);
    expect(tracker.listPending()).toEqual([]);
    expect(tracker.list()).toEqual([]);
  });

  it.each([
    ["the first agent's worktree fails before the next one starts", "claude-fix-login-flow"],
    ["a later agent's worktree fails and the earlier one rolls back", "codex-fix-login-flow"],
  ])("clears every naming entry when %s", async (_case, takenBranch) => {
    const repoRoot = await initRepo();
    run(["git", "branch", takenBranch], repoRoot);
    const tracker = new WorktreeCreationTracker();
    const lifecycle = makeLifecycleService(
      repoRoot,
      new FakeTmuxGateway(),
      new ProjectRuntime(),
      new FakeDockerGateway(),
      new FakeHookRunner(),
      AUTO_NAME_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService("fix-login-flow"),
      trackerCallbacks(tracker),
    );

    await expect(
      lifecycle.createWorktrees({ prompt: "Fix the login flow", agents: ["claude", "codex"] }),
    ).rejects.toThrow(`Branch already exists: ${takenBranch}`);
    expect(tracker.listPending()).toEqual([]);
    expect(tracker.list()).toEqual([]);
    expect(run(["git", "worktree", "list"], repoRoot)).not.toContain("fix-login-flow");
  });

  it("creates each agent's worktree under its own id, reported from the first phase", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const idsByBranch = new Map<string, Set<string>>();
    const finishedIds: string[] = [];
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      TEST_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService(),
      {
        onProgress: (progress) => {
          const ids = idsByBranch.get(progressBranch(progress)) ?? new Set<string>();
          ids.add(progress.worktreeId);
          idsByBranch.set(progressBranch(progress), ids);
        },
        onFinished: (worktreeId) => {
          finishedIds.push(worktreeId);
        },
      },
    );

    await lifecycle.createWorktrees({ branch: "feature/search", agents: ["claude", "codex"] });

    const git = new BunGitGateway();
    const claudeMeta = await readWorktreeMeta(
      await git.resolveWorktreeGitDir(join(repoRoot, "__worktrees", "claude-feature", "search")),
    );
    const codexMeta = await readWorktreeMeta(
      await git.resolveWorktreeGitDir(join(repoRoot, "__worktrees", "codex-feature", "search")),
    );
    const claudeId = claudeMeta?.worktreeId ?? "";
    const codexId = codexMeta?.worktreeId ?? "";

    expect(claudeId).not.toBe(codexId);
    expect(idsByBranch.get("claude-feature/search")).toEqual(new Set([claudeId]));
    expect(idsByBranch.get("codex-feature/search")).toEqual(new Set([codexId]));
    expect(finishedIds).toEqual([claudeId, codexId]);
  });

  it("force removes a dirty worktree", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const hooks = new FakeHookRunner();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), hooks);

    await lifecycle.createWorktree({ branch: "feature-dirty" });

    const worktreePath = join(repoRoot, "__worktrees", "feature-dirty");
    await Bun.write(join(worktreePath, "README.md"), "# dirty\n");

    await expect(lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-dirty"))).rejects.toMatchObject({
      status: 409,
    });
    expect(hooks.calls.filter((call) => call.name === "preRemove")).toHaveLength(0);

    await lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-dirty"), { force: true });

    expect(hooks.calls.filter((call) => call.name === "preRemove")).toHaveLength(1);
    expect((await new BunGitGateway().listWorktrees(repoRoot)).some((entry) => entry.path === worktreePath)).toBe(
      false,
    );
    expect(run(["git", "branch", "--list", "feature-dirty"], repoRoot)).toBe("");
  });

  it("keeps the branch when removing with keepBranch and reports whether it was deleted", async () => {
    const repoRoot = await initRepo();
    const lifecycle = makeLifecycleService(repoRoot, new FakeTmuxGateway(), new ProjectRuntime());
    await lifecycle.createWorktree({ branch: "feature-keep" });
    await lifecycle.createWorktree({ branch: "feature-drop" });

    expect(await lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-keep"), { keepBranch: true })).toEqual({
      branchDeleted: false,
    });
    expect(await lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-drop"))).toEqual({
      branchDeleted: true,
    });

    expect(run(["git", "branch", "--list", "feature-keep"], repoRoot)).not.toBe("");
    expect(run(["git", "branch", "--list", "feature-drop"], repoRoot)).toBe("");
  });

  it("skips dirty and unpushed closed worktrees when pruning, dry run included", async () => {
    const repoRoot = await initRepo();
    const tmux = new FakeTmuxGateway();
    const git = new AheadTrackingGitGateway(new Set(["feature-prune-ahead"]));
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      new ProjectRuntime(),
      new FakeDockerGateway(),
      new FakeHookRunner(),
      TEST_CONFIG,
      git,
    );
    for (const branch of ["feature-prune-clean", "feature-prune-dirty", "feature-prune-ahead"]) {
      await lifecycle.createWorktree({ branch });
      await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, branch));
    }
    await Bun.write(join(repoRoot, "__worktrees", "feature-prune-dirty", "README.md"), "# dirty\n");
    const expectedSkipped = [
      { branch: "feature-prune-dirty", reason: "dirty" },
      { branch: "feature-prune-ahead", reason: "unpushed" },
    ];

    const dryRun = await lifecycle.pruneWorktrees({ dryRun: true });
    expect(dryRun.removedBranches).toEqual(["feature-prune-clean"]);
    expect(dryRun.skipped).toEqual(expect.arrayContaining(expectedSkipped));
    expect(dryRun.skipped).toHaveLength(2);

    const result = await lifecycle.pruneWorktrees();
    expect(result.removedBranches).toEqual(["feature-prune-clean"]);
    expect(result.skipped).toEqual(expect.arrayContaining(expectedSkipped));
    expect(run(["git", "branch", "--list", "feature-prune-dirty"], repoRoot)).not.toBe("");
  });

  it("removes a detached worktree without deleting the branch named like its directory", async () => {
    const repoRoot = await initRepo();
    const lifecycle = makeLifecycleService(repoRoot, new FakeTmuxGateway(), new ProjectRuntime());
    const worktreePath = join(repoRoot, "__worktrees", "victim");
    run(["git", "branch", "victim"], repoRoot);
    run(["git", "worktree", "add", "--detach", worktreePath], repoRoot);

    await lifecycle.removeWorktree(makeUnmanagedWorktreeId(worktreePath));

    expect((await new BunGitGateway().listWorktrees(repoRoot)).some((entry) => entry.path === worktreePath)).toBe(
      false,
    );
    expect(run(["git", "branch", "--list", "victim"], repoRoot)).not.toBe("");
  });

  it("prunes a detached worktree without deleting the branch named like its directory", async () => {
    const repoRoot = await initRepo();
    const lifecycle = makeLifecycleService(repoRoot, new FakeTmuxGateway(), new ProjectRuntime());
    const worktreePath = join(repoRoot, "__worktrees", "victim");
    run(["git", "branch", "victim"], repoRoot);
    run(["git", "worktree", "add", "--detach", worktreePath], repoRoot);

    await lifecycle.pruneWorktrees();

    expect((await new BunGitGateway().listWorktrees(repoRoot)).some((entry) => entry.path === worktreePath)).toBe(
      false,
    );
    expect(run(["git", "branch", "--list", "victim"], repoRoot)).not.toBe("");
  });

  it("releases every port the removed worktree registered, kept ones included", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    let entries: PortRegistration[] = [];
    const portRegistrations = new PortRegistrationService({
      registry: {
        list: () => entries,
        replaceAll: (next) => {
          entries = next;
        },
      },
      portProbe: new FakePortProbe(),
      canBind: () => true,
    });
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      TEST_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService(),
      {},
      { listSessionIds: async () => [] },
      "http://127.0.0.1:5111",
      portRegistrations,
    );

    const removed = await lifecycle.createWorktree({ branch: "feature-ports-remove" });
    const kept = await lifecycle.createWorktree({ branch: "feature-ports-kept" });
    const projectDir = resolve(repoRoot);
    portRegistrations.register({ projectDir, worktreeId: removed.worktreeId, label: "web" }, { keep: true });
    portRegistrations.register({ projectDir, worktreeId: removed.worktreeId, label: "api" });
    portRegistrations.register({ projectDir, worktreeId: kept.worktreeId, label: "web" });

    await lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-ports-remove"));

    expect(portRegistrations.list(projectDir, removed.worktreeId)).toEqual([]);
    expect(portRegistrations.list(projectDir, kept.worktreeId)).toEqual([{ label: "web", port: 4102, keep: false }]);
  });

  it("releases the ports a failing postCreate hook registered", async () => {
    const repoRoot = await initRepo();
    const projectDir = resolve(repoRoot);
    let entries: PortRegistration[] = [];
    const portRegistrations = new PortRegistrationService({
      registry: {
        list: () => entries,
        replaceAll: (next) => {
          entries = next;
        },
      },
      portProbe: new FakePortProbe(),
      canBind: () => true,
    });
    const hooks = new FakeHookRunner((input) => {
      const worktreeId = input.env.WEBMUX_WORKTREE_ID ?? "";
      portRegistrations.register({ projectDir, worktreeId, label: "app" }, { keep: true });
      throw new Error("post-create failed");
    });
    const lifecycle = makeLifecycleService(
      repoRoot,
      new FakeTmuxGateway(),
      new ProjectRuntime(),
      new FakeDockerGateway(),
      hooks,
      TEST_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService(),
      {},
      { listSessionIds: async () => [] },
      "http://127.0.0.1:5111",
      portRegistrations,
    );

    await expect(lifecycle.createWorktree({ branch: "feature-ports-failed-create" })).rejects.toThrow(
      "post-create failed",
    );

    expect(entries).toEqual([]);
  });

  it("force removes a worktree that is ahead of its upstream", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const hooks = new FakeHookRunner();
    const git = new AheadTrackingGitGateway(new Set(["feature-ahead"]));
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), hooks, TEST_CONFIG, git);

    await lifecycle.createWorktree({ branch: "feature-ahead" });

    await expect(lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-ahead"))).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("unpushed"),
    });

    await lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-ahead"), { force: true });

    expect(hooks.calls.filter((call) => call.name === "preRemove")).toHaveLength(1);
    expect(run(["git", "branch", "--list", "feature-ahead"], repoRoot)).toBe("");
  });

  it("removes a fresh worktree without force when the repo has no remote", async () => {
    const repoRoot = await initRepo();
    run(["git", "update-ref", "-d", "refs/remotes/origin/main"], repoRoot);
    const lifecycle = makeLifecycleService(repoRoot, new FakeTmuxGateway(), new ProjectRuntime());
    await lifecycle.createWorktree({ branch: "feature-no-remote" });

    expect(await lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-no-remote"))).toEqual({
      branchDeleted: true,
    });
  });

  it("removes a fresh worktree without force when the base branch is ahead of origin", async () => {
    const repoRoot = await initRepo();
    await Bun.write(join(repoRoot, "local.txt"), "local\n");
    run(["git", "add", "local.txt"], repoRoot);
    run(["git", "commit", "-m", "local only"], repoRoot);
    const lifecycle = makeLifecycleService(repoRoot, new FakeTmuxGateway(), new ProjectRuntime());
    await lifecycle.createWorktree({ branch: "feature-base-ahead" });

    expect(await lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-base-ahead"))).toEqual({
      branchDeleted: true,
    });
  });

  it("refuses to remove a worktree with a local-only commit unless forced", async () => {
    const repoRoot = await initRepo();
    const lifecycle = makeLifecycleService(repoRoot, new FakeTmuxGateway(), new ProjectRuntime());
    await lifecycle.createWorktree({ branch: "feature-local-commit" });
    const worktreePath = join(repoRoot, "__worktrees", "feature-local-commit");
    await Bun.write(join(worktreePath, "work.txt"), "work\n");
    run(["git", "add", "work.txt"], worktreePath);
    run(["git", "commit", "-m", "work"], worktreePath);

    await expect(lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-local-commit"))).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("unpushed commits; use --force"),
    });

    expect(
      await lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-local-commit"), { force: true }),
    ).toEqual({ branchDeleted: true });
    expect(run(["git", "branch", "--list", "feature-local-commit"], repoRoot)).toBe("");
  });

  it("prunes a worktree with local-only commits once its PR is merged", async () => {
    const repoRoot = await initRepo();
    const tmux = new FakeTmuxGateway();
    let mergedId: string | null = null;
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      new ProjectRuntime(),
      new FakeDockerGateway(),
      new FakeHookRunner(),
      TEST_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService(),
      {},
      { listSessionIds: async () => [] },
      undefined,
      undefined,
      {},
      (worktreeId) => worktreeId === mergedId,
    );
    for (const branch of ["feature-squashed", "feature-unmerged"]) {
      await lifecycle.createWorktree({ branch });
      await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, branch));
      const worktreePath = join(repoRoot, "__worktrees", branch);
      await Bun.write(join(worktreePath, "work.txt"), `${branch}\n`);
      run(["git", "add", "work.txt"], worktreePath);
      run(["git", "commit", "-m", "work"], worktreePath);
    }
    mergedId = await worktreeIdOf(repoRoot, "feature-squashed");

    const result = await lifecycle.pruneWorktrees();

    expect(result.removedBranches).toEqual(["feature-squashed"]);
    expect(result.skipped).toEqual([{ branch: "feature-unmerged", reason: "unpushed" }]);
  });

  it("prunes only closed worktrees, leaving open ones untouched", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const docker = new FakeDockerGateway();
    const hooks = new FakeHookRunner();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, docker, hooks);

    await lifecycle.createWorktree({ branch: "feature-prune-host" });
    await lifecycle.createWorktree({ branch: "feature-prune-docker", profile: "sandbox" });
    // feature-prune-host is closed (no tmux window); feature-prune-docker stays open.
    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature-prune-host"));

    const result = await lifecycle.pruneWorktrees();

    expect(result.removedBranches).toEqual(["feature-prune-host"]);
    expect(hooks.calls.filter((call) => call.name === "preRemove").map((call) => call.cwd)).toEqual([
      join(repoRoot, "__worktrees", "feature-prune-host"),
    ]);
    expect(docker.removed).toEqual([]);
    expect(
      (await new BunGitGateway().listWorktrees(repoRoot))
        .filter((entry) => entry.path !== repoRoot)
        .map((entry) => entry.branch),
    ).toEqual(["feature-prune-docker"]);
    expect(run(["git", "branch", "--list", "feature-prune-host"], repoRoot)).toBe("");
    expect(run(["git", "branch", "--list", "feature-prune-docker"], repoRoot)).not.toBe("");
    expect(runtime.listWorktrees().map((entry) => entry.branch)).toEqual(["feature-prune-docker"]);
  });

  it("lists the closed worktrees without removing them on a dry run", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const hooks = new FakeHookRunner();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), hooks);

    await lifecycle.createWorktree({ branch: "feature-dry-closed" });
    await lifecycle.createWorktree({ branch: "feature-dry-open" });
    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature-dry-closed"));

    const result = await lifecycle.pruneWorktrees({ dryRun: true });

    expect(result.removedBranches).toEqual(["feature-dry-closed"]);
    expect(hooks.calls.filter((call) => call.name === "preRemove")).toEqual([]);
    expect(run(["git", "branch", "--list", "feature-dry-closed"], repoRoot)).not.toBe("");
  });

  it("leaves skipped worktrees alone and runs each removal through the guard", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), new FakeHookRunner());

    await lifecycle.createWorktree({ branch: "feature-busy" });
    await lifecycle.createWorktree({ branch: "feature-idle" });
    const busyId = await worktreeIdOf(repoRoot, "feature-busy");
    const idleId = await worktreeIdOf(repoRoot, "feature-idle");
    await lifecycle.closeWorktree(busyId);
    await lifecycle.closeWorktree(idleId);

    const guarded: string[] = [];
    const result = await lifecycle.pruneWorktrees({
      skip: (worktreeId) => worktreeId === busyId,
      guardRemoval: async (worktreeId, branch, remove) => {
        guarded.push(`${worktreeId}:${branch}`);
        return await remove();
      },
    });

    expect(result).toEqual({
      removedBranches: ["feature-idle"],
      skipped: [{ branch: "feature-busy", reason: "busy" }],
      failed: [],
    });
    expect(guarded).toEqual([`${idleId}:feature-idle`]);
    expect(run(["git", "branch", "--list", "feature-busy"], repoRoot)).not.toBe("");
    expect(run(["git", "branch", "--list", "feature-idle"], repoRoot)).toBe("");
  });

  it("skips a worktree reopened before its removal", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const hooks = new FakeHookRunner();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), hooks);

    await lifecycle.createWorktree({ branch: "feature-reopened" });
    const reopenedId = await worktreeIdOf(repoRoot, "feature-reopened");
    await lifecycle.closeWorktree(reopenedId);

    const result = await lifecycle.pruneWorktrees({
      guardRemoval: async (worktreeId, _branch, remove) => {
        await lifecycle.openWorktree(worktreeId);
        return await remove();
      },
    });

    expect(result).toEqual({
      removedBranches: [],
      skipped: [{ branch: "feature-reopened", reason: "reopened" }],
      failed: [],
    });
    expect(hooks.calls.filter((call) => call.name === "preRemove")).toEqual([]);
    expect(run(["git", "branch", "--list", "feature-reopened"], repoRoot)).not.toBe("");
  });

  it("keeps pruning past a failed or busy removal and reports each", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), new FakeHookRunner());

    for (const branch of ["feature-a-broken", "feature-b-busy", "feature-c-idle"]) {
      await lifecycle.createWorktree({ branch });
      await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, branch));
    }

    const result = await lifecycle.pruneWorktrees({
      guardRemoval: async (_worktreeId, branch, remove) => {
        if (branch === "feature-a-broken") throw new Error("hook exploded");
        if (branch === "feature-b-busy") throw new WorktreeBusyError(`Worktree is being removed: ${branch}`);
        return await remove();
      },
    });

    expect(result).toEqual({
      removedBranches: ["feature-c-idle"],
      skipped: [{ branch: "feature-b-busy", reason: "busy" }],
      failed: [{ branch: "feature-a-broken", error: "hook exploded" }],
    });
    expect(run(["git", "branch", "--list", "feature-c-idle"], repoRoot)).toBe("");
  });

  it("only removes the confirmed branches that are still closed", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), new FakeHookRunner());

    for (const branch of ["feature-confirmed", "feature-unconfirmed", "feature-open"]) {
      await lifecycle.createWorktree({ branch });
    }
    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature-confirmed"));
    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature-unconfirmed"));

    const result = await lifecycle.pruneWorktrees({ branches: ["feature-confirmed", "feature-open"] });

    expect(result).toEqual({ removedBranches: ["feature-confirmed"], skipped: [], failed: [] });
    expect(run(["git", "branch", "--list", "feature-unconfirmed"], repoRoot)).not.toBe("");
    expect(run(["git", "branch", "--list", "feature-open"], repoRoot)).not.toBe("");
  });

  it("aborts instead of treating every worktree as closed when tmux fails to list windows", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const hooks = new FakeHookRunner();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), hooks);

    await lifecycle.createWorktree({ branch: "feature-open" });
    tmux.listWindowsError = new Error("list tmux windows failed: server exited unexpectedly");

    await expect(lifecycle.pruneWorktrees()).rejects.toMatchObject({
      status: 422,
      message: "list tmux windows failed: server exited unexpectedly",
    });
    expect(hooks.calls.filter((call) => call.name === "preRemove")).toEqual([]);
    expect(run(["git", "branch", "--list", "feature-open"], repoRoot)).not.toBe("");
  });

  it("prunes every worktree when no tmux server is running", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, new FakeDockerGateway(), new FakeHookRunner());

    await lifecycle.createWorktree({ branch: "feature-no-server" });
    tmux.listWindowsError = new Error("list tmux windows failed: no server running on /tmp/tmux-1000/default");

    const result = await lifecycle.pruneWorktrees({ dryRun: true });

    expect(result).toEqual({ removedBranches: ["feature-no-server"], skipped: [], failed: [] });
  });

  it("prunes nothing when all worktrees are open", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const docker = new FakeDockerGateway();
    const hooks = new FakeHookRunner();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, docker, hooks);

    await lifecycle.createWorktree({ branch: "feature-open" });

    const result = await lifecycle.pruneWorktrees();

    expect(result.removedBranches).toEqual([]);
    expect(runtime.listWorktrees().map((entry) => entry.branch)).toEqual(["feature-open"]);
  });

  it("removes the sandbox container before deleting a docker worktree", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const docker = new FakeDockerGateway();
    const hooks = new FakeHookRunner();
    const lifecycle = makeLifecycleService(repoRoot, tmux, runtime, docker, hooks);

    await lifecycle.createWorktree({
      branch: "feature-remove-docker",
      profile: "sandbox",
    });

    await lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-remove-docker"));

    expect(
      hooks.calls.some(
        (call) =>
          call.name === "preRemove" &&
          call.cwd === join(repoRoot, "__worktrees", "feature-remove-docker") &&
          call.env.WEBMUX_RUNTIME === "docker",
      ),
    ).toBe(true);
    expect(docker.removed).toContain("feature-remove-docker");
    expect(
      (await new BunGitGateway().listWorktrees(repoRoot)).some((entry) => entry.branch === "feature-remove-docker"),
    ).toBe(false);
  });

  it("falls back to the first configured profile when no default profile exists", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      NO_DEFAULT_PROFILE_CONFIG,
    );

    await lifecycle.createWorktree({ branch: "feature-no-default-create" });

    const createdGitDir = await new BunGitGateway().resolveWorktreeGitDir(
      join(repoRoot, "__worktrees", "feature-no-default-create"),
    );
    expect((await readWorktreeMeta(createdGitDir))?.profile).toBe("slim");

    const unmanagedPath = join(repoRoot, "__worktrees", "feature-no-default-open");
    await new BunGitGateway().createWorktree({
      repoRoot,
      worktreePath: unmanagedPath,
      branch: "feature-no-default-open",
      mode: "new",
      baseBranch: "main",
    });

    await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature-no-default-open"));

    const openedGitDir = await new BunGitGateway().resolveWorktreeGitDir(unmanagedPath);
    expect((await readWorktreeMeta(openedGitDir))?.profile).toBe("slim");
  });

  it("disarmOneshot clears the oneshot block, records the outcome, and preserves other fields", async () => {
    const repoRoot = await initRepo();
    const lifecycle = makeLifecycleService(
      repoRoot,
      new FakeTmuxGateway(),
      new ProjectRuntime(),
      new FakeDockerGateway(),
    );
    await lifecycle.createWorktree({ branch: "feature/disarm" });
    const worktreePath = join(repoRoot, "__worktrees", "feature", "disarm");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(worktreePath);

    const baseMeta = await readWorktreeMeta(gitDir);
    if (!baseMeta) throw new Error("expected meta after createWorktree");
    await writeWorktreeMeta(gitDir, {
      ...baseMeta,
      oneshot: { autoCloseOnDone: true },
    });
    expect((await readWorktreeMeta(gitDir))?.oneshot).toBeDefined();

    const disarmed = await lifecycle.disarmOneshot(await worktreeIdOf(repoRoot, "feature/disarm"), {
      kind: "agentFinished",
      agentStatus: "idle",
      prOpened: true,
    });

    expect(disarmed).toBe(true);
    const after = await readWorktreeMeta(gitDir);
    expect(after?.oneshot).toBeUndefined();
    expect(after?.oneshotOutcome).toEqual({ kind: "agentFinished", agentStatus: "idle", prOpened: true });
    expect(after?.branch).toBe(baseMeta.branch);
    expect(after?.profile).toBe(baseMeta.profile);
    expect(after?.startupEnvValues).toEqual(baseMeta.startupEnvValues);

    // Idempotent: a second call returns false because there is nothing to clear,
    // and keeps the outcome of the run that actually ended.
    expect(
      await lifecycle.disarmOneshot(await worktreeIdOf(repoRoot, "feature/disarm"), { kind: "userTookOver" }),
    ).toBe(false);
    expect((await readWorktreeMeta(gitDir))?.oneshotOutcome).toEqual({
      kind: "agentFinished",
      agentStatus: "idle",
      prOpened: true,
    });
  });

  it("re-arming a oneshot run on open drops the previous run's outcome", async () => {
    const repoRoot = await initRepo();
    const lifecycle = makeLifecycleService(
      repoRoot,
      new FakeTmuxGateway(),
      new ProjectRuntime(),
      new FakeDockerGateway(),
    );
    await lifecycle.createWorktree({ branch: "feature/rearm" });
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(join(repoRoot, "__worktrees", "feature", "rearm"));
    const baseMeta = await readWorktreeMeta(gitDir);
    if (!baseMeta) throw new Error("expected meta after createWorktree");
    await writeWorktreeMeta(gitDir, { ...baseMeta, oneshotOutcome: { kind: "userTookOver" } });

    await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature/rearm"), { oneshot: { autoCloseOnDone: true } });

    const after = await readWorktreeMeta(gitDir);
    expect(after?.oneshot).toEqual({ autoCloseOnDone: true });
    expect(after?.oneshotOutcome).toBeUndefined();
  });

  it("re-appends the oneshot system prompt when a oneshot run is resumed", async () => {
    const repoRoot = await initRepo();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeLifecycleService(repoRoot, tmux, new ProjectRuntime());
    await lifecycle.createWorktree({ branch: "feature/oneshot-resume" });
    const worktreeId = await worktreeIdOf(repoRoot, "feature/oneshot-resume");
    await lifecycle.closeWorktree(worktreeId);

    await lifecycle.openWorktree(worktreeId, { oneshot: { autoCloseOnDone: true } });

    const { path, text } = await systemPromptOf(repoRoot, "feature/oneshot-resume");
    expect(text).toContain("be autonomous");
    expect(tmux.commands.at(-1)?.command).toContain(`--continue --append-system-prompt "$(cat '${path}')"`);
  });

  function makeTabLifecycle(
    repoRoot: string,
    tmux: FakeTmuxGateway,
    runtime: ProjectRuntime,
    rootSessionIds: string[] = ["root-session"],
  ): LifecycleService {
    return makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      TEST_CONFIG,
      new BunGitGateway(),
      new FakeAutoNameService(),
      {},
      { listSessionIds: async () => rootSessionIds },
    );
  }

  it("forks a tab into a parked pane and swaps it into the visible agent slot", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeTabLifecycle(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({ branch: "feature-fork" });
    const { tab } = await lifecycle.createWorktreeTab(await worktreeIdOf(repoRoot, "feature-fork"));

    const { path } = await systemPromptOf(repoRoot, "feature-fork");
    const forkCommand = tmux.commands.find((entry) => entry.command.includes("--fork-session"))?.command;
    expect(forkCommand).toContain(`--append-system-prompt "$(cat '${path}')"`);

    expect(tab.kind).toBe("fork");
    expect(tab.tabId).toBe("fork-1");
    expect(tab.label).toBe("Fork 1");
    expect(tab.sessionId).not.toBeNull();
    if (!tab.paneId) throw new Error("expected fork pane id");

    const session = buildProjectSessionName(repoRoot);
    expect(await tmux.hasWindow(session, buildWorktreeParkingWindowName("feature-fork"))).toBe(true);

    // The new fork is brought on-screen by swapping its parked pane into the visible slot.
    expect(tmux.swaps).toHaveLength(1);
    expect(tmux.swaps[0]?.source).toBe(tab.paneId);

    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(join(repoRoot, "__worktrees", "feature-fork"));
    const meta = await readWorktreeMeta(gitDir);
    expect(meta?.tabs?.map((entry) => entry.tabId)).toEqual(["root", "fork-1"]);
    expect(meta?.activeTabId).toBe("fork-1");
    // The outgoing root tab records the pane it was parked into, and its discovered session id.
    const rootEntry = meta?.tabs?.find((entry) => entry.tabId === "root");
    expect(rootEntry?.paneId).toBeTruthy();
    expect(rootEntry?.sessionId).toBe("root-session");
  });

  it("selects another tab by swapping its parked pane back into the visible slot", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeTabLifecycle(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({ branch: "feature-select" });
    await lifecycle.createWorktreeTab(await worktreeIdOf(repoRoot, "feature-select"));

    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(join(repoRoot, "__worktrees", "feature-select"));
    const beforeRootPaneId = (await readWorktreeMeta(gitDir))?.tabs?.find((entry) => entry.tabId === "root")?.paneId;
    if (!beforeRootPaneId) throw new Error("expected root pane id after fork");

    tmux.swaps.length = 0;
    await lifecycle.selectWorktreeTab(await worktreeIdOf(repoRoot, "feature-select"), "root");

    expect(tmux.swaps).toHaveLength(1);
    expect(tmux.swaps[0]?.source).toBe(beforeRootPaneId);

    const meta = await readWorktreeMeta(gitDir);
    expect(meta?.activeTabId).toBe("root");
  });

  it("deletes a fork tab, swapping the root back on-screen and killing the fork pane", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeTabLifecycle(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({ branch: "feature-del" });
    const { tab } = await lifecycle.createWorktreeTab(await worktreeIdOf(repoRoot, "feature-del"));
    if (!tab.paneId) throw new Error("expected fork pane id");

    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(join(repoRoot, "__worktrees", "feature-del"));
    const rootPaneId = (await readWorktreeMeta(gitDir))?.tabs?.find((entry) => entry.tabId === "root")?.paneId;
    if (!rootPaneId) throw new Error("expected root pane id after fork");

    tmux.swaps.length = 0;
    await lifecycle.deleteWorktreeTab(await worktreeIdOf(repoRoot, "feature-del"), "fork-1");

    // The deleted fork was active/on-screen, so the root is swapped back before its pane is killed.
    expect(tmux.swaps).toHaveLength(1);
    expect(tmux.swaps[0]?.source).toBe(rootPaneId);
    expect(tmux.killedPanes).toContain(tab.paneId);

    const meta = await readWorktreeMeta(gitDir);
    expect(meta?.tabs?.map((entry) => entry.tabId)).toEqual(["root"]);
    expect(meta?.activeTabId).toBe("root");
  });

  it("finds a worktree's windows for tab operations after its branch is renamed", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeTabLifecycle(repoRoot, tmux, runtime);
    const { worktreeId } = await lifecycle.createWorktree({ branch: "feature-tab-a" });
    const worktreePath = join(repoRoot, "__worktrees", "feature-tab-a");
    const session = buildProjectSessionName(repoRoot);
    const slotOf = (branch: string): string => `${session}:${buildWorktreeWindowName(branch)}.0`;
    const parkingWindows = (): TmuxWindowSummary[] =>
      tmux.snapshotWindows().filter((window) => window.worktreeId === worktreeId && window.role === "parking");

    // Each operation runs before a reconcile heals the window names to the new branch.
    run(["git", "branch", "-m", "feature-tab-b"], worktreePath);
    const { tab } = await lifecycle.createWorktreeTab(worktreeId);
    expect(tmux.swaps.at(-1)).toEqual({ source: tab.paneId ?? "", destination: slotOf("feature-tab-a") });

    run(["git", "branch", "-m", "feature-tab-c"], worktreePath);
    await lifecycle.selectWorktreeTab(worktreeId, "root");
    expect(tmux.swaps.at(-1)?.destination).toBe(slotOf("feature-tab-b"));

    run(["git", "branch", "-m", "feature-tab-d"], worktreePath);
    await lifecycle.createWorktreeTab(worktreeId);
    expect(parkingWindows()).toHaveLength(1);

    run(["git", "branch", "-m", "feature-tab-e"], worktreePath);
    await lifecycle.deleteWorktreeTab(worktreeId, "fork-2");
    expect(tmux.swaps.at(-1)?.destination).toBe(slotOf("feature-tab-d"));
    const meta = await readWorktreeMeta(await new BunGitGateway().resolveWorktreeGitDir(worktreePath));
    expect(meta?.tabs?.map((entry) => entry.tabId)).toEqual(["root", "fork-1"]);
  });

  it("rejects deleting the root tab", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeTabLifecycle(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({ branch: "feature-root-del" });

    await expect(
      lifecycle.deleteWorktreeTab(await worktreeIdOf(repoRoot, "feature-root-del"), "root"),
    ).rejects.toMatchObject({
      status: 400,
      message: "The root tab cannot be deleted",
    });
  });

  it("rebuilds parked fork panes and re-activates the previous tab on reopen", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeTabLifecycle(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({ branch: "feature-restore" });
    await lifecycle.createWorktreeTab(await worktreeIdOf(repoRoot, "feature-restore"));

    const session = buildProjectSessionName(repoRoot);
    const parkingWindow = buildWorktreeParkingWindowName("feature-restore");

    await lifecycle.closeWorktree(await worktreeIdOf(repoRoot, "feature-restore"));
    // Closing must tear down the parking window, not just the main agent window.
    expect(await tmux.hasWindow(session, parkingWindow)).toBe(false);

    tmux.swaps.length = 0;
    await lifecycle.openWorktree(await worktreeIdOf(repoRoot, "feature-restore"));

    // The parking window is rebuilt and the previously active fork is restored on-screen.
    expect(await tmux.hasWindow(session, parkingWindow)).toBe(true);
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(join(repoRoot, "__worktrees", "feature-restore"));
    const meta = await readWorktreeMeta(gitDir);
    expect(meta?.activeTabId).toBe("fork-1");
    const forkSessionId = meta?.tabs?.find((entry) => entry.tabId === "fork-1")?.sessionId;
    if (!forkSessionId) throw new Error("expected fork session id");
    const { path } = await systemPromptOf(repoRoot, "feature-restore");
    const restoredForkCommand = tmux.commands.findLast((entry) =>
      entry.command.includes(`--resume '${forkSessionId}'`),
    );
    expect(restoredForkCommand?.command).toContain(`--append-system-prompt "$(cat '${path}')"`);

    // The restore captures the visible-slot pane id once: the root tab's stored pane and the
    // swap destination must be the same value (a regression guard against a double read).
    expect(tmux.swaps).toHaveLength(1);
    const restoredRootPaneId = meta?.tabs?.find((entry) => entry.tabId === "root")?.paneId;
    if (!restoredRootPaneId) throw new Error("expected restored root pane id");
    expect(tmux.swaps[0]?.destination).toBe(restoredRootPaneId);
  });

  it.each([
    ["", false],
    [" after its branch is renamed", true],
  ])("rebuilds parked fork panes when the codex agent terminal is refreshed%s", async (_title, renameFirst) => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    // ensureRootSessionId + the pre-fork snapshot (calls 1-2) see only the root session;
    // once the fork pane is launched its session id becomes discoverable (call 3+), so a
    // Codex fork captures a non-null id and survives the restore on refresh.
    let listCalls = 0;
    const lifecycle = makeLifecycleService(
      repoRoot,
      tmux,
      runtime,
      new FakeDockerGateway(),
      new FakeHookRunner(),
      {
        ...TEST_CONFIG,
        workspace: { ...TEST_CONFIG.workspace, defaultAgent: "codex" },
        profiles: {
          ...TEST_CONFIG.profiles,
          default: { ...TEST_CONFIG.profiles.default, yolo: true },
        },
      },
      new BunGitGateway(),
      new FakeAutoNameService(),
      {},
      {
        listSessionIds: async () => {
          listCalls += 1;
          return listCalls <= 2 ? ["root-session"] : ["fork-session-1", "root-session"];
        },
      },
    );

    await lifecycle.createWorktree({ branch: "feature-codex-tab-refresh" });
    const worktreeId = await worktreeIdOf(repoRoot, "feature-codex-tab-refresh");
    await lifecycle.createWorktreeTab(worktreeId);

    const session = buildProjectSessionName(repoRoot);
    const parkingWindow = buildWorktreeParkingWindowName("feature-codex-tab-refresh");
    const gitDir = await new BunGitGateway().resolveWorktreeGitDir(
      join(repoRoot, "__worktrees", "feature-codex-tab-refresh"),
    );

    const beforeMeta = await readWorktreeMeta(gitDir);
    if (!beforeMeta) throw new Error("expected worktree metadata");
    const rootPaneBefore = beforeMeta.tabs?.find((entry) => entry.tabId === "root")?.paneId;
    const forkPaneBefore = beforeMeta.tabs?.find((entry) => entry.tabId === "fork-1")?.paneId;
    if (!rootPaneBefore || !forkPaneBefore) throw new Error("expected pane ids after fork");

    await writeWorktreeMeta(gitDir, {
      ...beforeMeta,
      agentTerminalStale: true,
      conversation: {
        provider: "codexAppServer",
        conversationId: "thread-refresh",
        threadId: "thread-refresh",
        cwd: join(repoRoot, "__worktrees", "feature-codex-tab-refresh"),
        lastSeenAt: "2026-04-15T10:00:00.000Z",
      },
    });

    tmux.swaps.length = 0;
    tmux.commands.length = 0;
    // Before a reconcile heals the window names, the parking window is still named after the old branch.
    if (renameFirst)
      run(
        ["git", "branch", "-m", "feature-codex-tab-renamed"],
        join(repoRoot, "__worktrees", "feature-codex-tab-refresh"),
      );
    await lifecycle.refreshAgentTerminal(worktreeId);

    // The parking window is rebuilt from a clean slate — exactly one fork pane, not a
    // duplicate stacked on top of the pre-refresh pane.
    const parkings = (await tmux.listWindows()).filter(
      (window) => window.worktreeId === worktreeId && window.role === "parking",
    );
    expect(parkings).toHaveLength(1);
    expect(parkings[0]?.paneCount).toBe(1);
    if (!renameFirst) expect(parkings[0]?.windowName).toBe(parkingWindow);
    // Exactly one main window carries the id: the freshly built one, named after the current branch.
    const mains = (await tmux.listWindows()).filter(
      (window) => window.worktreeId === worktreeId && window.role === "main",
    );
    expect(mains.map((window) => window.windowName)).toEqual([
      buildWorktreeWindowName(renameFirst ? "feature-codex-tab-renamed" : "feature-codex-tab-refresh"),
    ]);
    // The fork's codex session is resumed into the rebuilt parked pane.
    expect(tmux.commands.some((entry) => entry.command.includes("resume 'fork-session-1'"))).toBe(true);

    const meta = await readWorktreeMeta(gitDir);
    expect(meta?.activeTabId).toBe("fork-1");
    const rootAfter = meta?.tabs?.find((entry) => entry.tabId === "root");
    const forkAfter = meta?.tabs?.find((entry) => entry.tabId === "fork-1");
    // Pane ids are recaptured: the window was recreated, so the stale pre-refresh ids in
    // meta would otherwise make a later swap target a dead pane.
    expect(rootAfter?.paneId).not.toBe(rootPaneBefore);
    expect(forkAfter?.paneId).not.toBe(forkPaneBefore);
    expect(forkAfter?.sessionId).toBe("fork-session-1");

    // The previously active fork is brought back on-screen, and a subsequent select against
    // the refreshed (live) pane ids resolves instead of throwing on a stale pane.
    expect(tmux.swaps.length).toBeGreaterThan(0);
    // The fork is swapped into, and the root tab points at, that window's visible pane.
    const visibleSlot = `${session}:${mains[0]?.windowName}.0`;
    expect(tmux.paneIdTargets.get(tmux.swaps[0]?.destination ?? "")).toBe(visibleSlot);
    expect(tmux.paneIdTargets.get(rootAfter?.paneId ?? "")).toBe(visibleSlot);
    await lifecycle.selectWorktreeTab(worktreeId, "root");
    expect((await readWorktreeMeta(gitDir))?.activeTabId).toBe("root");
  });

  it("kills the parking window when removing a worktree with fork tabs", async () => {
    const repoRoot = await initRepo();
    const runtime = new ProjectRuntime();
    const tmux = new FakeTmuxGateway();
    const lifecycle = makeTabLifecycle(repoRoot, tmux, runtime);

    await lifecycle.createWorktree({ branch: "feature-remove" });
    await lifecycle.createWorktreeTab(await worktreeIdOf(repoRoot, "feature-remove"));

    const session = buildProjectSessionName(repoRoot);
    expect(await tmux.hasWindow(session, buildWorktreeParkingWindowName("feature-remove"))).toBe(true);

    await lifecycle.removeWorktree(await worktreeIdOf(repoRoot, "feature-remove"));

    // Both the main agent window and the parking window must be gone — no orphaned panes left
    // running against the deleted worktree directory.
    expect(await tmux.listWindows()).toEqual([]);
  });

  describe("agent modes", () => {
    /** A lifecycle whose agents can chat, recording what it asks of the chat session and the agent pane. */
    function makeChatLifecycle(
      repoRoot: string,
      tmux: FakeTmuxGateway,
      runtime: ProjectRuntime,
      opts: {
        chatBusy?: boolean;
        agentPanes?: () => WindowPane[];
        sessionIds?: string[];
        chatEnabled?: () => boolean;
        chatBlocker?: () => string | null;
        config?: ProjectConfig;
        defaultAgentMode?: AgentMode;
        chatAgents?: string[];
      } = {},
    ) {
      const events: string[] = [];
      const chatChecks: string[] = [];
      const modesAtStop: Array<string | undefined> = [];
      const lifecycle = makeLifecycleService(
        repoRoot,
        tmux,
        runtime,
        new FakeDockerGateway(),
        new FakeHookRunner(),
        opts.config ?? TEST_CONFIG,
        new BunGitGateway(),
        new FakeAutoNameService(),
        {},
        { listSessionIds: async () => opts.sessionIds ?? [] },
        undefined,
        undefined,
        {},
        () => false,
        {
          globalSettings: { get: () => ({ defaultAgentMode: opts.defaultAgentMode ?? "chat" }) },
          agentPanes: {
            listPanes: async () => opts.agentPanes?.() ?? null,
            splitLeftEdgePane: async (split) => {
              events.push(`split ${split.target} ${split.sizePct}%`);
              return "%agent";
            },
          },
          terminatePaneJob: async (pid) => {
            events.push(`terminate ${pid}`);
            return true;
          },
        },
      );
      lifecycle.bindAgentChat({
        canChat: (agent, profile) =>
          (opts.chatEnabled?.() ?? true) &&
          (opts.chatAgents ?? ["claude"]).includes(agent.id) &&
          profile.runtime === "host",
        chatBlocker: async () => {
          chatChecks.push("check");
          return opts.chatBlocker?.() ?? null;
        },
        isRunning: () => opts.chatBusy === true,
        stop: async (id) => {
          events.push(`stop chat ${id}`);
          const path = runtime.getWorktree(id)?.path;
          const gitDir = path ? await new BunGitGateway().resolveWorktreeGitDir(path) : null;
          modesAtStop.push(gitDir ? (await readWorktreeMeta(gitDir))?.agentMode : undefined);
        },
        startTurn: (id, text) => events.push(`turn ${id} ${text}`),
      });
      return { lifecycle, events, chatChecks, modesAtStop };
    }

    async function metaOf(repoRoot: string, branch: string) {
      const gitDir = await new BunGitGateway().resolveWorktreeGitDir(join(repoRoot, "__worktrees", branch));
      return await readWorktreeMeta(gitDir);
    }

    it("creates a chat worktree without an agent pane and sends its prompt as the first chat turn", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const runtime = new ProjectRuntime();
      const { lifecycle, events } = makeChatLifecycle(repoRoot, tmux, runtime);

      const { worktreeId } = await lifecycle.createWorktree({ branch: "chatty", prompt: "fix it" });

      expect((await metaOf(repoRoot, "chatty"))?.agentMode).toBe("chat");
      expect(tmux.snapshotWindows()).toEqual([expect.objectContaining({ paneCount: 1, worktreeId, role: "main" })]);
      expect(tmux.commands.some(({ command }) => command.includes("claude"))).toBe(false);
      expect(events).toEqual([`turn ${worktreeId} fix it`]);
      expect(runtime.getWorktree(worktreeId)?.agentMode).toBe("chat");
    });

    it("creates in terminal when the default mode is terminal, without checking the chat", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const { lifecycle, events, chatChecks } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime(), {
        defaultAgentMode: "terminal",
      });

      await lifecycle.createWorktree({ branch: "tui", prompt: "go" });

      expect((await metaOf(repoRoot, "tui"))?.agentMode).toBe("terminal");
      expect(tmux.snapshotWindows()[0]?.paneCount).toBe(2);
      expect(events).toEqual([]);
      expect(chatChecks).toEqual([]);
    });

    it("creates in terminal when asked, and refuses chat for a docker profile", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const { lifecycle } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime());

      await lifecycle.createWorktree({ branch: "tui", agentMode: "terminal" });
      expect((await metaOf(repoRoot, "tui"))?.agentMode).toBe("terminal");
      expect(tmux.snapshotWindows()[0]?.paneCount).toBe(2);

      await expect(
        lifecycle.createWorktree({ branch: "boxed", profile: "sandbox", agentMode: "chat" }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it("creates in terminal when the chat cannot start, and refuses an explicit chat request or a switch to chat", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const runtime = new ProjectRuntime();
      const reason = "ACP adapter @agentclientprotocol/claude-agent-acp is not installed";
      const { lifecycle, events } = makeChatLifecycle(repoRoot, tmux, runtime, { chatBlocker: () => reason });

      const { worktreeId } = await lifecycle.createWorktree({ branch: "fallback", prompt: "go" });
      expect((await metaOf(repoRoot, "fallback"))?.agentMode).toBe("terminal");
      expect(events).toEqual([]);
      expect(tmux.snapshotWindows()[0]?.paneCount).toBe(2);

      await expect(lifecycle.createWorktree({ branch: "wanted", agentMode: "chat" })).rejects.toMatchObject({
        status: 409,
        message: reason,
      });
      await expect(lifecycle.setAgentMode(worktreeId, "chat")).rejects.toMatchObject({ status: 409, message: reason });
      expect((await metaOf(repoRoot, "fallback"))?.agentMode).toBe("terminal");
    });

    it("switches to terminal by stopping the chat and putting the agent pane back at the window's left", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const runtime = new ProjectRuntime();
      const { lifecycle, events } = makeChatLifecycle(repoRoot, tmux, runtime);
      const { worktreeId } = await lifecycle.createWorktree({ branch: "chatty" });
      events.length = 0;
      tmux.commands.length = 0;

      expect(await lifecycle.setAgentMode(worktreeId, "terminal")).toEqual({ mode: "terminal", changed: true });

      const window = `${buildProjectSessionName(repoRoot)}:=${buildWorktreeWindowName("chatty")}`;
      expect(events).toEqual([`stop chat ${worktreeId}`, `split ${window} 75%`]);
      expect(tmux.commands).toEqual([{ target: "%agent", command: expect.stringContaining("claude") }]);
      const meta = await metaOf(repoRoot, "chatty");
      expect(meta?.agentMode).toBe("terminal");
      expect(meta?.tabs?.find((tab) => tab.tabId === "root")?.paneId).toBe("%agent");
      expect(runtime.getWorktree(worktreeId)?.agentMode).toBe("terminal");
      expect(await lifecycle.setAgentMode(worktreeId, "terminal")).toEqual({ mode: "terminal", changed: false });
    });

    it("switches to terminal by resuming the chat session with the system prompt", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const { lifecycle } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime());
      const { worktreeId } = await lifecycle.createWorktree({ branch: "chatty" });
      const gitDir = await new BunGitGateway().resolveWorktreeGitDir(join(repoRoot, "__worktrees", "chatty"));
      const meta = await readWorktreeMeta(gitDir);
      if (!meta) throw new Error("no meta");
      await writeWorktreeMeta(gitDir, {
        ...meta,
        conversation: {
          provider: "claudeCode",
          conversationId: "chat-session",
          sessionId: "chat-session",
          cwd: join(repoRoot, "__worktrees", "chatty"),
          lastSeenAt: "2026-12-01T00:00:00.000Z",
        },
      });
      tmux.commands.length = 0;

      await lifecycle.setAgentMode(worktreeId, "terminal");

      const { path, text } = await systemPromptOf(repoRoot, "chatty");
      expect(text).toContain("webmux");
      expect(tmux.commands.at(-1)?.command).toContain(
        `claude --resume 'chat-session' --append-system-prompt "$(cat '${path}')"`,
      );
    });

    it("switches to chat by stopping the TUI and closing its pane", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const runtime = new ProjectRuntime();
      const { lifecycle, events } = makeChatLifecycle(repoRoot, tmux, runtime, {
        agentPanes: () => [
          windowPane({ paneId: "%7", label: "agent", pid: 4242 }),
          windowPane({ paneId: "%8", index: 1, left: 100, label: "shell" }),
        ],
      });
      const { worktreeId } = await lifecycle.createWorktree({ branch: "tui", agentMode: "terminal" });

      expect(await lifecycle.setAgentMode(worktreeId, "chat")).toEqual({ mode: "chat", changed: true });

      expect(events).toEqual(["terminate 4242"]);
      expect(tmux.killedPanes).toEqual(["%7"]);
      expect((await metaOf(repoRoot, "tui"))?.agentMode).toBe("chat");
    });

    it("stores terminal mode before stopping the chat, so no new chat session starts next to the TUI", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const runtime = new ProjectRuntime();
      const { lifecycle, modesAtStop } = makeChatLifecycle(repoRoot, tmux, runtime);
      const { worktreeId } = await lifecycle.createWorktree({ branch: "chatty" });

      await lifecycle.setAgentMode(worktreeId, "terminal");

      expect(modesAtStop).toEqual(["terminal"]);
    });

    it("switching to chat stops only the agent's pane, never another one when the agent pane is gone", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const { lifecycle, events } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime(), {
        agentPanes: () => [
          windowPane({ paneId: "%8", label: "shell", pid: 4343 }),
          windowPane({ paneId: "%9", index: 1, left: 100, label: "web", command: "bun run dev", pid: 4444 }),
        ],
      });
      const { worktreeId } = await lifecycle.createWorktree({ branch: "tui", agentMode: "terminal" });

      expect(await lifecycle.setAgentMode(worktreeId, "chat")).toEqual({ mode: "chat", changed: true });

      expect(events).toEqual([]);
      expect(tmux.killedPanes).toEqual([]);
    });

    it("switching to chat resumes the TUI's latest session, not a fork tab's nor the one chat left", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const { lifecycle } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime(), {
        sessionIds: ["fork-session", "cleared-session", "chat-session"],
      });
      const { worktreeId } = await lifecycle.createWorktree({ branch: "tui", agentMode: "terminal" });
      const gitDir = await new BunGitGateway().resolveWorktreeGitDir(join(repoRoot, "__worktrees", "tui"));
      const meta = await readWorktreeMeta(gitDir);
      if (!meta) throw new Error("no meta");
      await writeWorktreeMeta(gitDir, {
        ...meta,
        conversation: {
          provider: "claudeCode",
          conversationId: "chat-session",
          sessionId: "chat-session",
          cwd: join(repoRoot, "__worktrees", "tui"),
          lastSeenAt: "2026-12-01T00:00:00.000Z",
        },
        tabs: [
          ...(meta.tabs ?? []),
          { tabId: "fork-1", kind: "fork", label: "Fork 1", seq: 1, sessionId: "fork-session", createdAt: "x" },
        ],
      });

      await lifecycle.setAgentMode(worktreeId, "chat");

      expect(conversationSessionId((await metaOf(repoRoot, "tui"))?.conversation)).toBe("cleared-session");
    });

    it("switching to terminal resumes the chat's session for any agent that chats over ACP", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const { lifecycle } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime(), { chatAgents: ["opencode"] });
      await withAcpSpec("opencode", async () => {
        const { worktreeId } = await lifecycle.createWorktree({ branch: "oc", agent: "opencode" });
        const gitDir = await new BunGitGateway().resolveWorktreeGitDir(join(repoRoot, "__worktrees", "oc"));
        const meta = await readWorktreeMeta(gitDir);
        if (!meta) throw new Error("no meta");
        expect(meta.agentMode).toBe("chat");
        await writeWorktreeMeta(gitDir, {
          ...meta,
          conversation: {
            provider: "opencode",
            conversationId: "ses_chat",
            sessionId: "ses_chat",
            cwd: join(repoRoot, "__worktrees", "oc"),
            lastSeenAt: "2026-12-01T00:00:00.000Z",
          },
        });
        tmux.commands.length = 0;

        await lifecycle.setAgentMode(worktreeId, "terminal");

        expect(tmux.commands).toEqual([{ target: "%agent", command: expect.stringContaining("--session 'ses_chat'") }]);
      });
    });

    it("opening a chat worktree keeps its open window, whose `webmux pane` panes a rebuild would kill", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const { lifecycle } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime());
      const { worktreeId } = await lifecycle.createWorktree({ branch: "chatty" });
      expect(tmux.createdWindows).toHaveLength(1);

      await lifecycle.openWorktree(worktreeId);
      expect(tmux.createdWindows).toHaveLength(1);

      for (const window of tmux.snapshotWindows()) await tmux.killWindow(window.sessionName, window.windowName);
      await lifecycle.openWorktree(worktreeId);
      expect(tmux.createdWindows).toHaveLength(2);
    });

    it("only checks that chat can start for a worktree that would run in chat", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const { lifecycle, chatChecks } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime());

      await lifecycle.createWorktree({ branch: "tui", agentMode: "terminal" });
      await lifecycle.createWorktree({ branch: "solo", prompt: "go", oneshot: { autoCloseOnDone: true } });
      expect(chatChecks).toEqual([]);
      await lifecycle.createWorktree({ branch: "chatty" });
      expect(chatChecks).toEqual(["check"]);
    });

    it("creates a worktree of a profile without an agent pane in terminal, where no agent runs", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const config: ProjectConfig = {
        ...TEST_CONFIG,
        profiles: {
          ...TEST_CONFIG.profiles,
          shells: { runtime: "host", envPassthrough: [], panes: [{ id: "shell", kind: "shell" }] },
        },
      };
      const { lifecycle, events } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime(), { config });

      await lifecycle.createWorktree({ branch: "plain", profile: "shells", prompt: "go" });

      expect((await metaOf(repoRoot, "plain"))?.agentMode).toBe("terminal");
      expect(events).toEqual([]);
    });

    it("opens a chat worktree whose chat can no longer start in terminal, on its TUI", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      let blocker: string | null = null;
      const { lifecycle } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime(), { chatBlocker: () => blocker });
      const { worktreeId } = await lifecycle.createWorktree({ branch: "chatty" });
      expect((await metaOf(repoRoot, "chatty"))?.agentMode).toBe("chat");

      blocker = "claude 2.0.0 is too old for chat: 2.1.328 or newer is required";
      for (const window of tmux.snapshotWindows()) await tmux.killWindow(window.sessionName, window.windowName);
      await lifecycle.openWorktree(worktreeId);

      expect(tmux.commands.some(({ command }) => command.includes("claude"))).toBe(true);
      expect((await metaOf(repoRoot, "chatty"))?.agentMode).toBe("terminal");
    });

    it("a chat worktree whose TUI runs because chat was off is terminal from then on", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      let chatEnabled = true;
      const { lifecycle } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime(), { chatEnabled: () => chatEnabled });
      const { worktreeId } = await lifecycle.createWorktree({ branch: "chatty" });

      chatEnabled = false;
      await lifecycle.openWorktree(worktreeId);

      expect(tmux.commands.some(({ command }) => command.includes("claude"))).toBe(true);
      expect((await metaOf(repoRoot, "chatty"))?.agentMode).toBe("terminal");
    });

    it("refuses to cut a chat turn in flight unless interrupting it", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const { lifecycle, events } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime(), { chatBusy: true });
      const { worktreeId } = await lifecycle.createWorktree({ branch: "chatty" });

      await expect(lifecycle.setAgentMode(worktreeId, "terminal")).rejects.toMatchObject({ status: 409 });
      expect((await metaOf(repoRoot, "chatty"))?.agentMode).toBe("chat");

      await lifecycle.setAgentMode(worktreeId, "terminal", { interrupt: true });
      expect(events).toContain(`stop chat ${worktreeId}`);
      expect((await metaOf(repoRoot, "chatty"))?.agentMode).toBe("terminal");
    });

    it("never prunes a chat worktree, which has no window while it has no pane", async () => {
      const repoRoot = await initRepo();
      const tmux = new FakeTmuxGateway();
      const { lifecycle } = makeChatLifecycle(repoRoot, tmux, new ProjectRuntime());
      await lifecycle.createWorktree({ branch: "chatty" });
      await lifecycle.createWorktree({ branch: "tui", agentMode: "terminal" });
      for (const window of tmux.snapshotWindows()) await tmux.killWindow(window.sessionName, window.windowName);

      const preview = await lifecycle.pruneWorktrees({ dryRun: true });

      const considered = [...preview.removedBranches, ...preview.skipped.map((entry) => entry.branch)];
      expect(considered).toContain("tui");
      expect(considered).not.toContain("chatty");
    });

    it("refuses tab operations in chat mode", async () => {
      const repoRoot = await initRepo();
      const { lifecycle } = makeChatLifecycle(repoRoot, new FakeTmuxGateway(), new ProjectRuntime());
      const { worktreeId } = await lifecycle.createWorktree({ branch: "chatty" });

      await expect(lifecycle.refreshAgentTerminal(worktreeId)).rejects.toMatchObject({ status: 409 });
    });
  });
});
