import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProjectsRegistryFile } from "../../backend/src/adapters/projects-registry";
import { buildProjectSessionName, buildWorktreeWindowName } from "../../backend/src/adapters/tmux";
import type { CreateLifecycleWorktreeInput, CreateLifecycleWorktreesInput, CreateLifecycleWorktreesResult, PruneWorktreesResult } from "../../backend/src/services/lifecycle-service";
import { makeUnmanagedWorktreeId } from "../../backend/src/services/worktree-identity";
import {
  findArtifactByIdOrPath,
  parseAddCommandArgs,
  parseArtifactCommandArgs,
  parseBranchCommandArgs,
  parseLabelCommandArgs,
  parseListCommandArgs,
  parsePortCommandArgs,
  parseProfileCommandArgs,
  parseSendCommandArgs,
  parseTabCommandArgs,
  formatWorktreeList,
  runWorktreeCommand,
  type ParsedAddCommand,
  type ListedWorktreeRow,
  type ParsedSendCommand,
  type WorktreeRuntimeLike,
} from "./worktree-commands";

function stubLifecycleService(calls: Array<{ method: string; value: unknown }>) {
  return {
    async createWorktree(input: CreateLifecycleWorktreeInput): Promise<{ branch: string; worktreeId: string }> {
      calls.push({ method: "createWorktree", value: input });
      return { branch: input.branch ?? "generated-branch", worktreeId: "wt-1" };
    },
    async createWorktrees(input: CreateLifecycleWorktreesInput): Promise<CreateLifecycleWorktreesResult> {
      calls.push({ method: "createWorktrees", value: input });
      const branch = input.branch ?? "generated-branch";
      const selectedAgents = input.agents ?? (input.agent ? [input.agent] : ["claude"]);
      const branches = selectedAgents.length > 1
        ? selectedAgents.map((agent) => `${agent}/${branch}`)
        : [branch];
      return { worktrees: branches.map((name, index) => ({ branch: name, worktreeId: `wt-${index + 1}` })) };
    },
    async openWorktree(worktreeId: string): Promise<{ branch: string; worktreeId: string }> {
      calls.push({ method: "openWorktree", value: worktreeId });
      return { branch: "feature/search", worktreeId };
    },
    async closeWorktree(worktreeId: string): Promise<void> {
      calls.push({ method: "closeWorktree", value: worktreeId });
    },
    async refreshAgentTerminal(worktreeId: string): Promise<{ branch: string; worktreeId: string }> {
      calls.push({ method: "refreshAgentTerminal", value: worktreeId });
      return { branch: "feature/search", worktreeId };
    },
    async setWorktreeArchived(worktreeId: string, archived: boolean): Promise<void> {
      calls.push({ method: "setWorktreeArchived", value: { worktreeId, archived } });
    },
    async setWorktreeLabel(worktreeId: string, label: string | null): Promise<{ label: string | null }> {
      calls.push({ method: "setWorktreeLabel", value: { worktreeId, label } });
      return { label };
    },
    async setWorktreeProfile(worktreeId: string, profile: string): Promise<{ profile: string; restarted: boolean }> {
      calls.push({ method: "setWorktreeProfile", value: { worktreeId, profile } });
      return { profile, restarted: true };
    },
    async removeWorktree(worktreeId: string): Promise<void> {
      calls.push({ method: "removeWorktree", value: worktreeId });
    },
    async mergeWorktree(worktreeId: string): Promise<void> {
      calls.push({ method: "mergeWorktree", value: worktreeId });
    },
    async pruneWorktrees(): Promise<PruneWorktreesResult> {
      calls.push({ method: "pruneWorktrees", value: null });
      return { removedBranches: ["feature/search", "feature/api"], skipped: [], failed: [] };
    },
  };
}

function stubGit(
  worktrees: Array<{ path: string; branch: string | null; bare: boolean }> = [],
  liveWorktrees = worktrees,
) {
  return {
    listWorktrees: async () => worktrees,
    listLiveWorktrees: async () => liveWorktrees,
    resolveWorktreeGitDir: async (cwd: string) => `${cwd}/.git`,
  };
}

function stubTmux(windows: Array<{ sessionName: string; windowName: string }> = []) {
  return { listWindows: async () => windows };
}

function stubConfig(mainBranch = "main"): WorktreeRuntimeLike["config"] {
  return { workspace: { mainBranch }, autoName: null };
}

function stubRuntime(overrides: Partial<WorktreeRuntimeLike> = {}): WorktreeRuntimeLike {
  return {
    projectDir: "/repo",
    config: stubConfig(),
    git: stubGit(),
    tmux: stubTmux(),
    lifecycleService: stubLifecycleService([]),
    ...overrides,
  };
}

/** Replace `globalThis.fetch`, keeping Bun's `fetch.preconnect` so the stub is a full `typeof fetch`. */
function stubFetch(impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): void {
  globalThis.fetch = Object.assign(impl, { preconnect: globalThis.fetch.preconnect });
}

const SEARCH_WORKTREE_PATH = "/repo/.worktrees/feature-search";
/** No meta is readable under the stub git dirs, so the CLI resolves the unmanaged id. */
const SEARCH_WORKTREE_ID = makeUnmanagedWorktreeId(SEARCH_WORKTREE_PATH);

function makeRuntime() {
  const calls: Array<{ method: string; value: unknown }> = [];

  return {
    calls,
    runtime: stubRuntime({
      config: stubConfig("develop"),
      git: stubGit([
        { path: "/repo", branch: "main", bare: false },
        { path: SEARCH_WORKTREE_PATH, branch: "feature/search", bare: false },
      ]),
      lifecycleService: stubLifecycleService(calls),
    }),
  };
}

describe("formatWorktreeList", () => {
  function row(branch: string, archived: boolean): ListedWorktreeRow {
    return { branch, label: null, isOpen: false, archived, prStates: [], info: "", searchText: branch };
  }

  it("hides archived worktrees in active mode with a notice", () => {
    const result = formatWorktreeList([row("live", false), row("old-a", true), row("old-b", true)], { mode: "active", search: "", allProjects: false });

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatch(/^live +closed$/);
    expect(result.notices).toEqual(["Hidden 2 archived worktrees. Use --all or --archived."]);
  });

  it("explains when only archived worktrees exist", () => {
    expect(formatWorktreeList([row("old", true)], { mode: "active", search: "", allProjects: false })).toEqual({
      rows: [],
      notices: ["No active worktrees found. 1 archived worktree hidden. Use --all or --archived."],
    });
  });

  it("reports an empty search result", () => {
    expect(formatWorktreeList([row("live", false)], { mode: "active", search: " x ", allProjects: false })).toEqual({
      rows: [],
      notices: ['No worktrees found for "x".'],
    });
  });
});

describe("parseAddCommandArgs", () => {
  it("parses the CLI add contract into lifecycle input", () => {
    expect(parseAddCommandArgs([
      "feature/search",
      "--base",
      "release/2026.03",
      "--profile",
      "sandbox",
      "--agent=codex",
      "--prompt",
      "Fix the search ranking",
      "--env",
      "FOO=bar",
      "--env=BAR=baz",
    ])).toEqual({
      input: {
        branch: "feature/search",
        baseBranch: "release/2026.03",
        profile: "sandbox",
        agents: ["codex"],
        prompt: "Fix the search ranking",
        envOverrides: {
          FOO: "bar",
          BAR: "baz",
        },
      },
      detach: false,
      fromLinearIssueId: null,
      branchExplicit: true,
    } satisfies ParsedAddCommand);
  });

  it("parses --existing flag", () => {
    expect(parseAddCommandArgs(["feature/search", "--existing"])).toEqual({
      input: { branch: "feature/search", mode: "existing" },
      detach: false,
      fromLinearIssueId: null,
      branchExplicit: true,
    });
  });

  it("parses --existing with other flags", () => {
    expect(parseAddCommandArgs(["feature/search", "--existing", "--agent", "claude", "--detach"])).toEqual({
      input: { branch: "feature/search", mode: "existing", agents: ["claude"] },
      detach: true,
      fromLinearIssueId: null,
      branchExplicit: true,
    });
  });

  it("parses --detach flag", () => {
    expect(parseAddCommandArgs(["feature/search", "--detach"])).toEqual({
      input: { branch: "feature/search" },
      detach: true,
      fromLinearIssueId: null,
      branchExplicit: true,
    });
  });

  it("parses -d shorthand", () => {
    expect(parseAddCommandArgs(["-d", "feature/search"])).toEqual({
      input: { branch: "feature/search" },
      detach: true,
      fromLinearIssueId: null,
      branchExplicit: true,
    });
  });

  it("parses repeated --agent flags", () => {
    expect(parseAddCommandArgs(["feature/search", "--agent=claude", "--agent", "gemini"])).toEqual({
      input: { branch: "feature/search", agents: ["claude", "gemini"] },
      detach: false,
      fromLinearIssueId: null,
      branchExplicit: true,
    });
  });

  it("rejects empty agent ids", () => {
    expect(() => parseAddCommandArgs(["feature/search", "--agent", "   "])).toThrow("Agent id cannot be empty");
  });

  it("returns null for help", () => {
    expect(parseAddCommandArgs(["--help"])).toBeNull();
  });

  it("parses --from-linear", () => {
    expect(parseAddCommandArgs(["--from-linear", "ENG-12"])).toEqual({
      input: {},
      detach: false,
      fromLinearIssueId: "ENG-12",
      branchExplicit: false,
    });
  });

  it("rejects malformed --from-linear values", () => {
    expect(() => parseAddCommandArgs(["--from-linear", "eng-1"]))
      .toThrow("--from-linear expects an issue id like ENG-123");
  });

  it("accepts --branch override alongside --from-linear", () => {
    const parsed = parseAddCommandArgs(["--from-linear", "ENG-12", "--branch", "feat/override"]);
    expect(parsed?.input.branch).toBe("feat/override");
    expect(parsed?.branchExplicit).toBe(true);
    expect(parsed?.fromLinearIssueId).toBe("ENG-12");
  });
});

describe("parseBranchCommandArgs", () => {
  it("parses the required branch argument", () => {
    expect(parseBranchCommandArgs(["feature/search"])).toBe("feature/search");
  });

  it("returns null for help", () => {
    expect(parseBranchCommandArgs(["--help"])).toBeNull();
  });

  it("rejects invalid worktree names", () => {
    expect(() => parseBranchCommandArgs(["feature..search"])).toThrow("Invalid worktree name");
  });
});

describe("parseTabCommandArgs", () => {
  it("defaults to the list action", () => {
    expect(parseTabCommandArgs(["feature"])).toEqual({ branch: "feature", action: "list" });
  });

  it("parses the new action", () => {
    expect(parseTabCommandArgs(["feature", "new"])).toEqual({ branch: "feature", action: "new" });
  });

  it("parses switch and close with a tab id", () => {
    expect(parseTabCommandArgs(["feature", "switch", "fork-2"])).toEqual({ branch: "feature", action: "switch", tabId: "fork-2" });
    expect(parseTabCommandArgs(["feature", "close", "fork-2"])).toEqual({ branch: "feature", action: "close", tabId: "fork-2" });
  });

  it("requires a tab id for switch and close", () => {
    expect(() => parseTabCommandArgs(["feature", "switch"])).toThrow("requires a <tabId>");
    expect(() => parseTabCommandArgs(["feature", "close"])).toThrow("requires a <tabId>");
  });

  it("rejects unknown actions and missing branch", () => {
    expect(() => parseTabCommandArgs(["feature", "bogus"])).toThrow("Unknown tab action");
    expect(() => parseTabCommandArgs([])).toThrow("Missing required argument");
  });

  it("returns null for help", () => {
    expect(parseTabCommandArgs(["--help"])).toBeNull();
  });
});

describe("parseListCommandArgs", () => {
  it("parses list filters", () => {
    expect(parseListCommandArgs(["--all", "--search", "search"])).toEqual({
      mode: "all",
      search: "search",
      allProjects: false,
    });
  });

  it("parses --all-projects alone and combined with archive and search filters", () => {
    expect(parseListCommandArgs(["--all-projects"])).toEqual({ mode: "active", search: "", allProjects: true });
    expect(parseListCommandArgs(["--all-projects", "--all"])).toEqual({ mode: "all", search: "", allProjects: true });
    expect(parseListCommandArgs(["--archived", "--all-projects"])).toEqual({ mode: "archived", search: "", allProjects: true });
    expect(parseListCommandArgs(["--search=fix", "--all-projects"])).toEqual({ mode: "active", search: "fix", allProjects: true });
  });

  it("returns null for help", () => {
    expect(parseListCommandArgs(["--help"])).toBeNull();
  });

  it("rejects conflicting archive filters", () => {
    expect(() => parseListCommandArgs(["--all", "--archived"])).toThrow("Cannot use --archived with --all");
  });
});

describe("parseSendCommandArgs", () => {
  it("parses positional branch and prompt", () => {
    expect(parseSendCommandArgs(["feature/search", "Fix the bug"])).toEqual({
      branch: "feature/search",
      text: "Fix the bug",
    } satisfies ParsedSendCommand);
  });

  it("parses --prompt flag instead of positional", () => {
    expect(parseSendCommandArgs(["feature/search", "--prompt", "Fix the bug"])).toEqual({
      branch: "feature/search",
      text: "Fix the bug",
    });
  });

  it("parses --preamble flag", () => {
    expect(parseSendCommandArgs(["feature/search", "Fix the bug", "--preamble", "You are a helpful assistant"])).toEqual({
      branch: "feature/search",
      text: "Fix the bug",
      preamble: "You are a helpful assistant",
    });
  });

  it("returns null for help", () => {
    expect(parseSendCommandArgs(["--help"])).toBeNull();
  });

  it("throws on missing branch", () => {
    expect(() => parseSendCommandArgs([])).toThrow("Missing required argument: <branch>");
  });

  it("throws on missing prompt", () => {
    expect(() => parseSendCommandArgs(["feature/search"])).toThrow("Missing required argument: <prompt>");
  });

  it("throws on invalid branch name", () => {
    expect(() => parseSendCommandArgs(["feature..search", "Fix it"])).toThrow("Invalid worktree name");
  });

  it("rejects --prompt when positional prompt is already set", () => {
    expect(() => parseSendCommandArgs(["feature/search", "Fix the bug", "--prompt", "other"])).toThrow("Cannot use --prompt with a positional prompt argument");
  });
});

describe("parseLabelCommandArgs", () => {
  it("parses branch and label text", () => {
    expect(parseLabelCommandArgs(["feature/search", "Search", "ranking"])).toEqual({
      branch: "feature/search",
      label: "Search ranking",
    });
  });

  it("parses --clear", () => {
    expect(parseLabelCommandArgs(["feature/search", "--clear"])).toEqual({
      branch: "feature/search",
      label: null,
    });
  });

  it("parses --label", () => {
    expect(parseLabelCommandArgs(["feature/search", "--label", "Search ranking"])).toEqual({
      branch: "feature/search",
      label: "Search ranking",
    });
  });

  it("returns null for help", () => {
    expect(parseLabelCommandArgs(["--help"])).toBeNull();
  });

  it("rejects --clear with label text", () => {
    expect(() => parseLabelCommandArgs(["feature/search", "--clear", "Search"])).toThrow("Cannot use --clear with a label");
  });

  it("rejects --label with positional label text", () => {
    expect(() => parseLabelCommandArgs(["feature/search", "--label", "Search", "extra"]))
      .toThrow("Cannot use --label with a positional label");
  });
});

describe("parseProfileCommandArgs", () => {
  it("parses branch and profile name", () => {
    expect(parseProfileCommandArgs(["feature/search", "full"])).toEqual({
      branch: "feature/search",
      profile: "full",
    });
  });

  it("parses --profile", () => {
    expect(parseProfileCommandArgs(["feature/search", "--profile=full"])).toEqual({
      branch: "feature/search",
      profile: "full",
    });
  });

  it("returns null for help", () => {
    expect(parseProfileCommandArgs(["--help"])).toBeNull();
  });

  it("requires a profile name", () => {
    expect(() => parseProfileCommandArgs(["feature/search"])).toThrow("Missing required argument: <profile>");
  });

  it("rejects --profile with a positional profile", () => {
    expect(() => parseProfileCommandArgs(["feature/search", "--profile", "full", "slim"]))
      .toThrow("Cannot use --profile with a positional profile");
  });

  it("rejects invalid worktree names", () => {
    expect(() => parseProfileCommandArgs(["feature..search", "full"])).toThrow("Invalid worktree name");
  });
});

describe("runWorktreeCommand", () => {
  it("prints each creation phase of add, naming the branch first when only a prompt is given", async () => {
    const stdout: string[] = [];
    const exitCode = await runWorktreeCommand(
      { command: "add", args: ["--prompt", "Fix the login flow"], projectDir: "/repo", port: 5111 },
      {
        createRuntime: ({ onCreateProgress }) => stubRuntime({
          config: stubConfig("develop"),
          lifecycleService: {
            ...stubLifecycleService([]),
            async createWorktrees(): Promise<CreateLifecycleWorktreesResult> {
              onCreateProgress?.({ worktreeId: "wt-1", profile: "default", agent: "claude", phase: "naming_branch", source: "ui" });
              onCreateProgress?.({
                worktreeId: "wt-1",
                branch: "fix-login-flow",
                path: "/repo/__worktrees/fix-login-flow",
                profile: "default",
                agent: "claude",
                phase: "creating_worktree",
                source: "ui",
              });
              return { worktrees: [{ branch: "fix-login-flow", worktreeId: "wt-1" }] };
            },
          },
        }),
        stdout: (message) => stdout.push(message),
        stderr: () => {},
        switchToTmuxWindow: () => {},
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["Naming branch", "Creating worktree", "Created worktree fix-login-flow"]);
  });

  it("dispatches add through the lifecycle service and switches to tmux", async () => {
    const { runtime, calls } = makeRuntime();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const switchCalls: Array<{ projectDir: string; branch: string }> = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "add",
        args: ["feature/search", "--base", "release/base", "--agent", "codex", "--env", "FOO=bar"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
        switchToTmuxWindow: (projectDir, branch) => switchCalls.push({ projectDir, branch }),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([
      {
        method: "createWorktrees",
        value: {
          branch: "feature/search",
          baseBranch: "release/base",
          agents: ["codex"],
          envOverrides: { FOO: "bar" },
        },
      },
    ]);
    expect(stdout).toEqual(["Created worktree feature/search"]);
    expect(stderr).toEqual([]);
    expect(switchCalls).toEqual([{ projectDir: "/repo", branch: "feature/search" }]);
  });

  it("dispatches add --existing with mode existing", async () => {
    const { runtime, calls } = makeRuntime();
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "add",
        args: ["feature/remote-branch", "--existing"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        stdout: (message) => stdout.push(message),
        switchToTmuxWindow: () => {},
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([
      {
        method: "createWorktrees",
        value: {
          branch: "feature/remote-branch",
          mode: "existing",
        },
      },
    ]);
    expect(stdout).toEqual(["Created worktree feature/remote-branch"]);
  });

  it("passes the server-resolved project prefix to the runtime so control.env carries it", async () => {
    const { runtime } = makeRuntime();
    const createdWith: Array<{ prefix?: string }> = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "add",
        args: ["feature/search", "--detach"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: (options) => {
          createdWith.push({ prefix: options.prefix });
          return runtime;
        },
        resolveProjectPrefix: async () => "myproject",
        stdout: () => {},
        switchToTmuxWindow: () => {},
      },
    );

    expect(exitCode).toBe(0);
    expect(createdWith).toEqual([{ prefix: "myproject" }]);
  });

  it("skips tmux switch when --detach is passed to add", async () => {
    const { runtime } = makeRuntime();
    const stdout: string[] = [];
    const switchCalls: Array<{ projectDir: string; branch: string }> = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "add",
        args: ["feature/search", "--detach"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        stdout: (message) => stdout.push(message),
        switchToTmuxWindow: (projectDir, branch) => switchCalls.push({ projectDir, branch }),
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["Created worktree feature/search"]);
    expect(switchCalls).toEqual([]);
  });

  it("dispatches repeated --agent flags through createWorktrees and switches to primary branch", async () => {
    const { runtime, calls } = makeRuntime();
    const stdout: string[] = [];
    const switchCalls: Array<{ projectDir: string; branch: string }> = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "add",
        args: ["feature/search", "--agent=claude", "--agent=codex"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        stdout: (message) => stdout.push(message),
        switchToTmuxWindow: (projectDir, branch) => switchCalls.push({ projectDir, branch }),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([
      {
        method: "createWorktrees",
        value: {
          branch: "feature/search",
          agents: ["claude", "codex"],
        },
      },
    ]);
    expect(stdout).toEqual([
      "Created worktree claude/feature/search",
      "Created worktree codex/feature/search",
    ]);
    expect(switchCalls).toEqual([{ projectDir: "/repo", branch: "claude/feature/search" }]);
  });

  it("dispatches open through the lifecycle service and switches to tmux", async () => {
    const { runtime, calls } = makeRuntime();
    const stdout: string[] = [];
    const switchCalls: Array<{ projectDir: string; branch: string }> = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "open",
        args: ["feature/search"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        stdout: (message) => stdout.push(message),
        switchToTmuxWindow: (projectDir, branch) => switchCalls.push({ projectDir, branch }),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ method: "openWorktree", value: SEARCH_WORKTREE_ID }]);
    expect(stdout).toEqual(["Opened worktree feature/search"]);
    expect(switchCalls).toEqual([{ projectDir: "/repo", branch: "feature/search" }]);
  });

  it("dispatches refresh through the lifecycle service", async () => {
    const { runtime, calls } = makeRuntime();
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "refresh",
        args: ["feature/search"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ method: "refreshAgentTerminal", value: SEARCH_WORKTREE_ID }]);
    expect(stdout).toEqual(["Refreshed agent terminal for feature/search"]);
  });

  it("dispatches archive through the lifecycle service", async () => {
    const { runtime, calls } = makeRuntime();
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "archive",
        args: ["feature/search"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ method: "setWorktreeArchived", value: { worktreeId: SEARCH_WORKTREE_ID, archived: true } }]);
    expect(stdout).toEqual(["Archived worktree feature/search"]);
  });

  it("dispatches label updates through the lifecycle service", async () => {
    const { runtime, calls } = makeRuntime();
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "label",
        args: ["feature/search", "Search", "ranking"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ method: "setWorktreeLabel", value: { worktreeId: SEARCH_WORKTREE_ID, label: "Search ranking" } }]);
    expect(stdout).toEqual(['Labeled worktree feature/search as "Search ranking"']);
  });

  it("dispatches label clears through the lifecycle service", async () => {
    const { runtime, calls } = makeRuntime();
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "label",
        args: ["feature/search", "--clear"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ method: "setWorktreeLabel", value: { worktreeId: SEARCH_WORKTREE_ID, label: null } }]);
    expect(stdout).toEqual(["Cleared label for feature/search"]);
  });

  it("dispatches profile switches through the lifecycle service", async () => {
    const { runtime, calls } = makeRuntime();
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "profile",
        args: ["feature/search", "full"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ method: "setWorktreeProfile", value: { worktreeId: SEARCH_WORKTREE_ID, profile: "full" } }]);
    expect(stdout).toEqual(['Switched feature/search to profile "full" and restarted the session']);
  });

  it("prints subcommand help without creating a runtime", async () => {
    let createRuntimeCalled = false;
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "merge",
        args: ["--help"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => {
          createRuntimeCalled = true;
          throw new Error("unexpected");
        },
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(createRuntimeCalled).toBe(false);
    expect(stdout).toEqual(["Usage:\n  webmux merge <branch>"]);
  });

  it("prints the configured merge target on success", async () => {
    const { runtime, calls } = makeRuntime();
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "merge",
        args: ["feature/search"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ method: "mergeWorktree", value: SEARCH_WORKTREE_ID }]);
    expect(stdout).toEqual(["Merged feature/search into develop"]);
  });

  it("prunes closed worktrees after confirmation", async () => {
    const { runtime, calls } = makeRuntime();
    runtime.git = stubGit([
      { path: "/repo", branch: "main", bare: false },
      { path: "/repo/.worktrees/feature-search", branch: "feature/search", bare: false },
      { path: "/repo/.worktrees/feature-api", branch: "feature/api", bare: false },
    ]);
    const stdout: string[] = [];
    const confirmCalls: number[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "prune",
        args: [],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        confirmPrune: async (count) => {
          confirmCalls.push(count);
          return true;
        },
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(confirmCalls).toEqual([2]);
    expect(calls).toEqual([{ method: "pruneWorktrees", value: null }]);
    expect(stdout).toEqual(["Pruned 2 worktrees: feature/search, feature/api"]);
  });

  it("counts only closed worktrees toward the prune confirmation", async () => {
    const { runtime, calls } = makeRuntime();
    runtime.git = stubGit([
      { path: "/repo", branch: "main", bare: false },
      { path: "/repo/.worktrees/feature-search", branch: "feature/search", bare: false },
      { path: "/repo/.worktrees/feature-api", branch: "feature/api", bare: false },
    ]);
    runtime.tmux = stubTmux([
      { sessionName: buildProjectSessionName("/repo"), windowName: buildWorktreeWindowName("feature/api") },
    ]);
    const stdout: string[] = [];
    const confirmCalls: number[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "prune",
        args: [],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        confirmPrune: async (count) => {
          confirmCalls.push(count);
          return true;
        },
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(confirmCalls).toEqual([1]);
    expect(calls).toEqual([{ method: "pruneWorktrees", value: null }]);
  });

  it("does not prune when every worktree is open", async () => {
    const { runtime, calls } = makeRuntime();
    runtime.git = stubGit([
      { path: "/repo", branch: "main", bare: false },
      { path: "/repo/.worktrees/feature-search", branch: "feature/search", bare: false },
    ]);
    runtime.tmux = stubTmux([
      { sessionName: buildProjectSessionName("/repo"), windowName: buildWorktreeWindowName("feature/search") },
    ]);
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "prune",
        args: [],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        confirmPrune: async () => true,
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([]);
    expect(stdout).toEqual(["No closed worktrees to prune."]);
  });

  it("aborts prune when confirmation is declined", async () => {
    const { runtime, calls } = makeRuntime();
    runtime.git = stubGit([
      { path: "/repo", branch: "main", bare: false },
      { path: "/repo/.worktrees/feature-search", branch: "feature/search", bare: false },
    ]);
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "prune",
        args: [],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => runtime,
        confirmPrune: async () => false,
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([]);
    expect(stdout).toEqual(["Aborted."]);
  });

  it("returns a failing exit code when lifecycle execution fails", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "remove",
        args: ["feature/search"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => stubRuntime({
          git: stubGit([{ path: SEARCH_WORKTREE_PATH, branch: "feature/search", bare: false }]),
          lifecycleService: {
            ...stubLifecycleService([]),
            async removeWorktree(): Promise<void> {
              throw new Error("Worktree has uncommitted changes: feature/search");
            },
          },
        }),
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
      },
    );

    expect(exitCode).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(["Error: Worktree has uncommitted changes: feature/search"]);
  });

  it("reports an unknown branch without calling the lifecycle service", async () => {
    const calls: Array<{ method: string; value: unknown }> = [];
    const stderr: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "close", args: ["feature/missing"], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => stubRuntime({ lifecycleService: stubLifecycleService(calls) }),
        stdout: () => {},
        stderr: (message) => stderr.push(message),
      },
    );

    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(stderr).toEqual(["Error: Worktree not found: feature/missing"]);
  });

  it("does not resolve a branch whose worktree directory is gone", async () => {
    const calls: Array<{ method: string; value: unknown }> = [];
    const stderr: string[] = [];
    const entries = [
      { path: "/repo", branch: "main", bare: false },
      { path: SEARCH_WORKTREE_PATH, branch: "feature/search", bare: false },
    ];

    const exitCode = await runWorktreeCommand(
      { command: "close", args: ["feature/search"], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => stubRuntime({
          git: stubGit(entries, entries.slice(0, 1)),
          lifecycleService: stubLifecycleService(calls),
        }),
        stdout: () => {},
        stderr: (message) => stderr.push(message),
      },
    );

    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(stderr).toEqual(["Error: Worktree not found: feature/search"]);
  });

  it("rejects invalid branch arguments before creating a runtime", async () => {
    let createRuntimeCalled = false;
    const stderr: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "open",
        args: ["feature..search"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        createRuntime: () => {
          createRuntimeCalled = true;
          throw new Error("unexpected");
        },
        stderr: (message) => stderr.push(message),
      },
    );

    expect(exitCode).toBe(1);
    expect(createRuntimeCalled).toBe(false);
    expect(stderr).toEqual(["Error: Invalid worktree name"]);
  });

  it("lists worktrees with open/closed status", async () => {
    const sessionName = buildProjectSessionName("/repo");
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "list", args: [], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => stubRuntime({
          git: stubGit([
            { path: "/repo", branch: "main", bare: false },
            { path: "/repo/.worktrees/fix-bug", branch: "fix-bug", bare: false },
            { path: "/repo/.worktrees/my-feature", branch: "my-feature", bare: false },
          ]),
          tmux: stubTmux([
            { sessionName, windowName: buildWorktreeWindowName("my-feature") },
          ]),
        }),
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toHaveLength(2);
    expect(stdout[0]).toContain("my-feature");
    expect(stdout[0]).toContain("open");
    expect(stdout[1]).toContain("fix-bug");
    expect(stdout[1]).toContain("closed");
  });

  it("lists and searches workspace labels", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "webmux-cli-labels-"));
    try {
      const projectDir = join(tempDir, "repo");
      const worktreePath = join(projectDir, ".worktrees", "random-name");
      const metaDir = join(worktreePath, ".git", "webmux");
      await mkdir(metaDir, { recursive: true });
      await Bun.write(join(metaDir, "meta.json"), JSON.stringify({
        schemaVersion: 1,
        worktreeId: "wt_random",
        branch: "random-name",
        label: "Search ranking",
        createdAt: "2026-05-12T00:00:00.000Z",
        profile: "default",
        agent: "codex",
        runtime: "host",
        startupEnvValues: {},
      }));
      const stdout: string[] = [];

      const exitCode = await runWorktreeCommand(
        { command: "list", args: ["--search", "ranking"], projectDir, port: 5111 },
        {
          createRuntime: () => stubRuntime({
            projectDir,
            git: stubGit([
              { path: projectDir, branch: "main", bare: false },
              { path: worktreePath, branch: "random-name", bare: false },
            ]),
          }),
          stdout: (msg) => stdout.push(msg),
        },
      );

      expect(exitCode).toBe(0);
      expect(stdout).toHaveLength(1);
      expect(stdout[0]).toContain("Search ranking (random-name)");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("prints empty message when no worktrees exist", async () => {
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "list", args: [], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => stubRuntime({
          git: stubGit([{ path: "/repo", branch: "main", bare: false }]),
        }),
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["No worktrees found."]);
  });

  it("prints list help without creating a runtime", async () => {
    let createRuntimeCalled = false;
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "list", args: ["--help"], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => {
          createRuntimeCalled = true;
          throw new Error("unexpected");
        },
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(exitCode).toBe(0);
    expect(createRuntimeCalled).toBe(false);
    expect(stdout).toHaveLength(1);
    expect(stdout[0]).toContain("webmux list [--all|--archived] [--search <text>] [--all-projects]");
    expect(stdout[0]).toContain("--all-projects");
  });

  describe("list --all-projects", () => {
    const stripAnsi = (line: string): string => line.replace(/\u001b\[\d+m/g, "");
    let tempDir = "";
    let gammaDir = "";
    let listWindowsCalls = 0;

    beforeEach(async () => {
      tempDir = await mkdtemp(join(tmpdir(), "webmux-cli-all-projects-"));
      gammaDir = join(tempDir, "gamma");
      await mkdir(join(gammaDir, ".git", "webmux"), { recursive: true });
      await Bun.write(join(gammaDir, ".git", "webmux", "archive.json"), JSON.stringify({
        schemaVersion: 1,
        entries: [{ path: `${gammaDir}/.worktrees/old-idea`, archivedAt: "2026-05-12T00:00:00.000Z" }],
      }));
      listWindowsCalls = 0;
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    function projectRuntime(projectDir: string, branches: string[]): WorktreeRuntimeLike {
      return stubRuntime({
        projectDir,
        git: stubGit([
          { path: projectDir, branch: "main", bare: false },
          ...branches.map((branch) => ({ path: `${projectDir}/.worktrees/${branch}`, branch, bare: false })),
        ]),
        tmux: {
          listWindows: async () => {
            listWindowsCalls++;
            return ["/alpha", "/beta", gammaDir].map((dir) => ({
              sessionName: buildProjectSessionName(dir),
              windowName: buildWorktreeWindowName(dir === "/alpha" ? "fix-bug" : dir === "/beta" ? "search-ui" : "live"),
            }));
          },
        },
      });
    }

    function projects(): Array<{ path: string; name: string; addedAt: number }> {
      return [
        { path: "/alpha", name: "alpha", addedAt: 1 },
        { path: "/broken", name: "broken", addedAt: 2 },
        { path: "/empty", name: "empty", addedAt: 3 },
        { path: "/beta", name: "beta", addedAt: 4 },
        { path: gammaDir, name: "gamma", addedAt: 5 },
      ];
    }

    async function runListAllProjects(
      args: string[],
      entries = projects(),
    ): Promise<{ exitCode: number; stdout: string[]; projectDirs: string[] }> {
      const stdout: string[] = [];
      const projectDirs: string[] = [];
      const exitCode = await runWorktreeCommand(
        { command: "list", args, projectDir: "/not-a-project", port: 5111 },
        {
          readProjects: () => ({ ok: true, entries }),
          pathExists: (path) => path !== "/deleted",
          createRuntime: ({ projectDir }) => {
            projectDirs.push(projectDir);
            if (projectDir === "/broken") throw new Error("fatal: not a git repository\nhint: run git init");
            if (projectDir === "/empty") return projectRuntime(projectDir, []);
            if (projectDir === "/alpha") return projectRuntime(projectDir, ["fix-bug", "add-search"]);
            if (projectDir === gammaDir) return projectRuntime(projectDir, ["live", "old-idea"]);
            return projectRuntime(projectDir, ["search-ui"]);
          },
          stdout: (msg) => stdout.push(msg),
        },
      );
      return { exitCode, stdout: stdout.map(stripAnsi), projectDirs };
    }

    it("groups worktrees per project, indents multi-line errors and exits 1 when a project failed", async () => {
      const { exitCode, stdout, projectDirs } = await runListAllProjects(["--all-projects"]);

      expect(exitCode).toBe(1);
      expect(projectDirs).toEqual(["/alpha", "/broken", "/empty", "/beta", gammaDir]);
      expect(stdout).toHaveLength(17);
      expect(stdout[0]).toBe("alpha /alpha");
      expect(stdout[1]).toMatch(/^ {2}fix-bug +open/);
      expect(stdout[2]).toMatch(/^ {2}add-search +closed/);
      expect(stdout.slice(3, 10)).toEqual([
        "",
        "broken /broken",
        "  Failed to list worktrees: fatal: not a git repository",
        "  hint: run git init",
        "",
        "empty /empty",
        "  No worktrees found.",
      ]);
      expect(stdout[10]).toBe("");
      expect(stdout[11]).toBe("beta /beta");
      expect(stdout[12]).toMatch(/^ {2}search-ui +open/);
      expect(stdout[13]).toBe("");
      expect(stdout[14]).toBe(`gamma ${gammaDir}`);
      expect(stdout[15]).toMatch(/^ {2}live +open/);
      expect(stdout[16]).toBe("  Hidden 1 archived worktree. Use --all or --archived.");
    });

    it("lists tmux windows once for all projects", async () => {
      await runListAllProjects(["--all-projects"]);

      expect(listWindowsCalls).toBe(1);
    });

    it("applies --search and archive filters to every project", async () => {
      const { stdout } = await runListAllProjects(["--all-projects", "--archived", "--search", "search"]);

      expect(stdout).toEqual([
        "alpha /alpha",
        "  No archived worktrees found.",
        "",
        "broken /broken",
        "  Failed to list worktrees: fatal: not a git repository",
        "  hint: run git init",
        "",
        "empty /empty",
        "  No worktrees found.",
        "",
        "beta /beta",
        "  No archived worktrees found.",
        "",
        `gamma ${gammaDir}`,
        "  No archived worktrees found.",
      ]);
    });

    it("applies --search to every project", async () => {
      const { stdout } = await runListAllProjects(["--all-projects", "--search", "search"]);

      expect(stdout[1]).toMatch(/^ {2}add-search +closed$/);
      expect(stdout[2]).toBe("");
      expect(stdout[11]).toMatch(/^ {2}search-ui +open$/);
      expect(stdout[14]).toBe("  No worktrees found for \"search\".");
      expect(stdout).toHaveLength(15);
    });

    it("reports a deleted project folder without creating its runtime", async () => {
      const { exitCode, stdout, projectDirs } = await runListAllProjects(
        ["--all-projects"],
        [{ path: "/deleted", name: "deleted", addedAt: 1 }, { path: "/beta", name: "beta", addedAt: 2 }],
      );

      expect(exitCode).toBe(1);
      expect(projectDirs).toEqual(["/beta"]);
      expect(stdout[0]).toBe("deleted /deleted");
      expect(stdout[1]).toBe("  Path not found: /deleted");
      expect(stdout[2]).toBe("");
      expect(stdout[3]).toBe("beta /beta");
      expect(stdout[4]).toMatch(/^ {2}search-ui +open/);
    });

    it("exits 0 when every project lists", async () => {
      const { exitCode } = await runListAllProjects(["--all-projects"], [{ path: "/beta", name: "beta", addedAt: 1 }]);

      expect(exitCode).toBe(0);
    });

    it("prints a hint when no project is registered", async () => {
      const stdout: string[] = [];
      const exitCode = await runWorktreeCommand(
        { command: "list", args: ["--all-projects"], projectDir: "/not-a-project", port: 5111 },
        {
          readProjects: () => ({ ok: true, entries: [] }),
          createRuntime: () => { throw new Error("unexpected"); },
          stdout: (msg) => stdout.push(msg),
        },
      );

      expect(exitCode).toBe(0);
      expect(stdout).toEqual(["No projects registered. Use `webmux project add` to add one."]);
    });
    it("reports a corrupt registry instead of an empty one", async () => {
      const dir = await mkdtemp(join(tmpdir(), "webmux-cli-registry-"));
      const file = join(dir, "projects.json");
      await Bun.write(file, "{ not json");
      const stdout: string[] = [];
      const stderr: string[] = [];
      try {
        const exitCode = await runWorktreeCommand(
          { command: "list", args: ["--all-projects"], projectDir: "/not-a-project", port: 5111 },
          {
            readProjects: () => readProjectsRegistryFile(file),
            createRuntime: () => { throw new Error("unexpected"); },
            stdout: (msg) => stdout.push(msg),
            stderr: (msg) => stderr.push(msg),
          },
        );

        expect(exitCode).toBe(1);
        expect(stdout).toEqual([]);
        expect(stderr).toHaveLength(1);
        expect(stderr[0]).toStartWith(`Invalid JSON in ${file}`);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  it("prints prune help without creating a runtime", async () => {
    let createRuntimeCalled = false;
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "prune", args: ["--help"], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => {
          createRuntimeCalled = true;
          throw new Error("unexpected");
        },
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(exitCode).toBe(0);
    expect(createRuntimeCalled).toBe(false);
    expect(stdout).toEqual(["Usage:\n  webmux prune"]);
  });

  describe("send", () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it("sends the correct HTTP request to the server, addressing the worktree by id", async () => {
      const resolved: string[] = [];
      const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
      stubFetch(async (input: string | URL | Request, init?: RequestInit) => {
        fetchCalls.push({ url: String(input), init: init! });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });

      const stdout: string[] = [];
      const exitCode = await runWorktreeCommand(
        {
          command: "send",
          args: ["feature/search", "Fix the bug", "--preamble", "Be concise"],
          projectDir: "/repo",
          port: 5111,
        },
        {
          createRuntime: () => { throw new Error("unexpected"); },
          resolveServedProject: async () => "myproject",
          resolveWorktreeId: async (projectDir, branch) => {
            resolved.push(`${projectDir} ${branch}`);
            return "wt_search";
          },
          stdout: (msg) => stdout.push(msg),
        },
      );

      expect(exitCode).toBe(0);
      expect(stdout).toEqual(["Sent prompt to feature/search"]);
      expect(resolved).toEqual(["/repo feature/search"]);
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0].url).toBe("http://localhost:5111/api/projects/myproject/worktrees/wt_search/send");
      expect(fetchCalls[0].init.method).toBe("POST");
      expect(JSON.parse(fetchCalls[0].init.body as string)).toEqual({
        text: "Fix the bug",
        preamble: "Be concise",
      });
    });

    it("reports server errors with the error message", async () => {
      stubFetch(async () => {
        return new Response(JSON.stringify({ error: "Worktree is being created: wt_new" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      });

      const stderr: string[] = [];
      const exitCode = await runWorktreeCommand(
        {
          command: "send",
          args: ["feature/new", "Fix it"],
          projectDir: "/repo",
          port: 5111,
        },
        {
          createRuntime: () => { throw new Error("unexpected"); },
          resolveServedProject: async () => "myproject",
          resolveWorktreeId: async () => "wt_new",
          stderr: (msg) => stderr.push(msg),
        },
      );

      expect(exitCode).toBe(1);
      expect(stderr).toEqual(["Error: Worktree is being created: wt_new"]);
    });

    it("reports an unknown branch without calling the server", async () => {
      let fetchCalled = false;
      stubFetch(async () => {
        fetchCalled = true;
        return new Response("", { status: 200 });
      });

      const stderr: string[] = [];
      const exitCode = await runWorktreeCommand(
        { command: "send", args: ["no-such", "Fix it"], projectDir: "/repo", port: 5111 },
        {
          createRuntime: () => { throw new Error("unexpected"); },
          resolveServedProject: async () => "myproject",
          resolveWorktreeId: async (_projectDir, branch) => { throw new Error(`Worktree not found: ${branch}`); },
          stderr: (msg) => stderr.push(msg),
        },
      );

      expect(exitCode).toBe(1);
      expect(fetchCalled).toBe(false);
      expect(stderr).toEqual(["Error: Worktree not found: no-such"]);
    });

    it("shows a friendly message when the server is unreachable", async () => {
      stubFetch(async () => {
        throw new TypeError("fetch failed");
      });

      const stderr: string[] = [];
      const exitCode = await runWorktreeCommand(
        {
          command: "send",
          args: ["feature/search", "Fix it"],
          projectDir: "/repo",
          port: 9999,
        },
        {
          createRuntime: () => { throw new Error("unexpected"); },
          resolveServedProject: async () => "myproject",
          resolveWorktreeId: async () => "wt_search",
          stderr: (msg) => stderr.push(msg),
        },
      );

      expect(exitCode).toBe(1);
      expect(stderr).toEqual(["Error: Could not connect to webmux server on port 9999. Is it running?"]);
    });

    it("prints send help without making a request", async () => {
      let fetchCalled = false;
      stubFetch(async () => {
        fetchCalled = true;
        return new Response("", { status: 200 });
      });

      const stdout: string[] = [];
      const exitCode = await runWorktreeCommand(
        {
          command: "send",
          args: ["--help"],
          projectDir: "/repo",
          port: 5111,
        },
        {
          createRuntime: () => { throw new Error("unexpected"); },
          stdout: (msg) => stdout.push(msg),
        },
      );

      expect(exitCode).toBe(0);
      expect(fetchCalled).toBe(false);
      expect(stdout[0]).toContain("webmux send");
    });
  });
});

describe("runWorktreeCommand restore", () => {
  const SESSION = buildProjectSessionName("/repo");

  function makeRestoreRuntime(options: {
    worktrees?: Array<{ path: string; branch: string | null; bare: boolean }>;
    windows?: Array<{ sessionName: string; windowName: string }>;
    openWorktree?: (worktreeId: string) => Promise<{ branch: string; worktreeId: string }>;
  }) {
    const opened: string[] = [];
    return {
      opened,
      runtime: stubRuntime({
        git: stubGit(options.worktrees),
        tmux: stubTmux(options.windows),
        lifecycleService: {
          ...stubLifecycleService([]),
          async openWorktree(worktreeId: string): Promise<{ branch: string; worktreeId: string }> {
            if (options.openWorktree) return options.openWorktree(worktreeId);
            opened.push(worktreeId);
            return { branch: worktreeId, worktreeId };
          },
        },
      }),
    };
  }

  it("re-opens saved sessions that are not already open", async () => {
    const { runtime, opened } = makeRestoreRuntime({
      worktrees: [
        { path: "/repo", branch: "main", bare: false },
        { path: "/repo/wt/feature-a", branch: "feature-a", bare: false },
        { path: "/repo/wt/feature-b", branch: "feature-b", bare: false },
      ],
      windows: [{ sessionName: SESSION, windowName: buildWorktreeWindowName("feature-b") }],
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const switchCalls: Array<{ projectDir: string; branch: string }> = [];

    const exitCode = await runWorktreeCommand(
      { command: "restore", args: [], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => runtime,
        stdout: (m) => stdout.push(m),
        stderr: (m) => stderr.push(m),
        switchToTmuxWindow: (projectDir, branch) => switchCalls.push({ projectDir, branch }),
        readOpenSessions: async () => ({
          schemaVersion: 1,
          savedAt: "2026-06-27T12:00:00.000Z",
          branches: ["feature-a", "feature-b"],
        }),
      },
    );

    expect(exitCode).toBe(0);
    expect(opened).toEqual([makeUnmanagedWorktreeId("/repo/wt/feature-a")]);
    expect(stdout).toEqual([
      "Restored feature-a",
      "Already open: feature-b",
      "Restored 1 session, skipped 1.",
    ]);
    expect(stderr).toEqual([]);
    expect(switchCalls).toEqual([{ projectDir: "/repo", branch: "feature-a" }]);
  });

  it("reports when there are no saved sessions", async () => {
    const { runtime } = makeRestoreRuntime({});
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "restore", args: [], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => runtime,
        stdout: (m) => stdout.push(m),
        switchToTmuxWindow: () => {},
        readOpenSessions: async () => ({ schemaVersion: 1, savedAt: "", branches: [] }),
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["No saved sessions to restore."]);
  });

  it("skips saved branches whose worktree no longer exists", async () => {
    const { runtime, opened } = makeRestoreRuntime({
      worktrees: [{ path: "/repo", branch: "main", bare: false }],
    });
    const stdout: string[] = [];
    const stderr: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "restore", args: [], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => runtime,
        stdout: (m) => stdout.push(m),
        stderr: (m) => stderr.push(m),
        switchToTmuxWindow: () => {},
        readOpenSessions: async () => ({ schemaVersion: 1, savedAt: "x", branches: ["gone"] }),
      },
    );

    expect(exitCode).toBe(0);
    expect(opened).toEqual([]);
    expect(stderr).toEqual(["Skipping gone: worktree no longer exists"]);
    expect(stdout).toEqual(["Restored 0 sessions, skipped 1."]);
  });

  it("returns exit code 1 and reports when a restore fails", async () => {
    const { runtime } = makeRestoreRuntime({
      worktrees: [
        { path: "/repo", branch: "main", bare: false },
        { path: "/repo/wt/feature-a", branch: "feature-a", bare: false },
      ],
      openWorktree: async () => { throw new Error("boom feature-a"); },
    });
    const stdout: string[] = [];
    const stderr: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "restore", args: [], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => runtime,
        stdout: (m) => stdout.push(m),
        stderr: (m) => stderr.push(m),
        switchToTmuxWindow: () => {},
        readOpenSessions: async () => ({ schemaVersion: 1, savedAt: "x", branches: ["feature-a"] }),
      },
    );

    expect(exitCode).toBe(1);
    expect(stderr).toEqual(["Failed to restore feature-a: boom feature-a"]);
    expect(stdout).toEqual(["Restored 0 sessions, 1 failed."]);
  });

  it("prints restore help with --help", async () => {
    const stdout: string[] = [];
    const exitCode = await runWorktreeCommand(
      { command: "restore", args: ["--help"], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => { throw new Error("unexpected"); },
        stdout: (m) => stdout.push(m),
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout[0]).toContain("webmux restore");
  });
});

describe("parsePortCommandArgs", () => {
  const x = { kind: "branch", name: "feature/x" } as const;

  it("registers a label against the current worktree, optionally with a fixed port", () => {
    expect(parsePortCommandArgs(["web"], x)).toEqual({ action: "register", target: x, label: "web" });
    expect(parsePortCommandArgs(["web", "--port", "5173"], x))
      .toEqual({ action: "register", target: x, label: "web", port: 5173 });
  });

  it("parses --keep, alone or with --port", () => {
    expect(parsePortCommandArgs(["web", "--keep"], x))
      .toEqual({ action: "register", target: x, label: "web", keep: true });
    expect(parsePortCommandArgs(["--keep", "web", "--port", "5173"], x))
      .toEqual({ action: "register", target: x, label: "web", port: 5173, keep: true });
  });

  it("parses ls and rm, and lets --worktree override the default", () => {
    expect(parsePortCommandArgs(["ls"], x)).toEqual({ action: "list", target: x });
    expect(parsePortCommandArgs(["rm", "web", "--worktree", "other"], x))
      .toEqual({ action: "remove", target: { kind: "branch", name: "other" }, label: "web" });
  });

  it("defaults to an id target, and lets --worktree override it with a branch", () => {
    const id = { kind: "id", id: "wt_1" } as const;
    expect(parsePortCommandArgs(["web"], id)).toEqual({ action: "register", target: id, label: "web" });
    expect(parsePortCommandArgs(["ls", "--worktree", "feature/x"], id)).toEqual({ action: "list", target: x });
  });

  it("rejects bad input", () => {
    expect(() => parsePortCommandArgs(["web"], null)).toThrow("--worktree");
    expect(() => parsePortCommandArgs([], x)).toThrow("<label>");
    expect(() => parsePortCommandArgs(["Web"], x)).toThrow("Invalid label");
    expect(() => parsePortCommandArgs(["web", "--port", "99999"], x)).toThrow("Invalid port");
    expect(() => parsePortCommandArgs(["rm", "web", "--port", "1"], x)).toThrow("--port");
    expect(() => parsePortCommandArgs(["rm", "web", "--keep"], x)).toThrow("--keep");
    expect(() => parsePortCommandArgs(["ls", "--keep"], x)).toThrow("no arguments");
  });

  it("returns null for --help", () => {
    expect(parsePortCommandArgs(["--help"], null)).toBeNull();
  });
});

describe("runWorktreeCommand tab", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("resolves the branch once and addresses every tab action by worktree id", async () => {
    const calls: string[] = [];
    stubFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${String(input)}`);
      if (String(input).endsWith("/tabs")) {
        return Response.json({ tab: { tabId: "fork-1", kind: "fork", label: "Fork 1", seq: 1, sessionId: null, createdAt: "" } }, { status: 201 });
      }
      if (method === "GET") {
        return Response.json({ worktrees: [{ id: "wt_search", branch: "feature/renamed", tabs: [{ tabId: "root", label: "Main" }], activeTabId: "root" }] });
      }
      return Response.json({ ok: true });
    });
    const resolved: string[] = [];
    const stdout: string[] = [];
    const runTab = (args: string[]): Promise<number> => runWorktreeCommand(
      { command: "tab", args: ["feature/search", ...args], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => { throw new Error("unexpected"); },
        resolveServedProject: async () => "myproject",
        resolveWorktreeId: async (_projectDir, branch) => {
          resolved.push(branch);
          return "wt_search";
        },
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(await runTab(["new"])).toBe(0);
    expect(await runTab(["switch", "fork-1"])).toBe(0);
    expect(await runTab(["close", "fork-1"])).toBe(0);
    expect(await runTab([])).toBe(0);

    const base = "http://localhost:5111/api/projects/myproject/worktrees/wt_search";
    expect(calls).toEqual([
      `POST ${base}/tabs`,
      `POST ${base}/tabs/fork-1/select`,
      `DELETE ${base}/tabs/fork-1`,
      "GET http://localhost:5111/api/projects/myproject/worktrees",
    ]);
    expect(resolved).toEqual(["feature/search", "feature/search", "feature/search", "feature/search"]);
    expect(stdout).toEqual([
      "Created Fork 1 (fork-1) in feature/search",
      "Switched feature/search to tab fork-1",
      "Closed tab fork-1 in feature/search",
      `★ ${"Main".padEnd(10)} root`,
    ]);
  });
});

describe("runWorktreeCommand port", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("prints only the allocated port so it can be captured with $(...)", async () => {
    const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
    stubFetch(async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init: init! });
      return Response.json({ label: "web", port: 4100, keep: false });
    });

    const stdout: string[] = [];
    const exitCode = await runWorktreeCommand(
      { command: "port", args: ["web"], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => { throw new Error("unexpected"); },
        resolveServedProject: async () => "myproject",
        resolveDefaultPortTarget: () => ({ kind: "branch", name: "feature/search" }),
        resolveWorktreeId: async (_projectDir, branch) => (branch === "feature/search" ? "wt_search" : "wt_unknown"),
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["4100"]);
    expect(fetchCalls[0].url).toBe("http://localhost:5111/api/projects/myproject/worktrees/wt_search/ports");
    expect(fetchCalls[0].init.method).toBe("POST");
    expect(JSON.parse(fetchCalls[0].init.body as string)).toEqual({ label: "web" });
  });

  it("sends keep when registering with --keep", async () => {
    const bodies: unknown[] = [];
    stubFetch(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(init!.body as string));
      return Response.json({ label: "web", port: 4100, keep: true });
    });

    const stdout: string[] = [];
    const exitCode = await runWorktreeCommand(
      { command: "port", args: ["web", "--keep"], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => { throw new Error("unexpected"); },
        resolveServedProject: async () => "myproject",
        resolveDefaultPortTarget: () => ({ kind: "branch", name: "feature/search" }),
        resolveWorktreeId: async (_projectDir, branch) => (branch === "feature/search" ? "wt_search" : "wt_unknown"),
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["4100"]);
    expect(bodies).toEqual([{ label: "web", keep: true }]);
  });

  it("lists registrations with their status", async () => {
    stubFetch(async () => Response.json({
      ports: [
        { label: "web", port: 4100, keep: false, running: true },
        { label: "api", port: 4101, keep: false, running: false },
        { label: "oauth", port: 4102, keep: true, running: false },
      ],
    }));

    const stdout: string[] = [];
    const exitCode = await runWorktreeCommand(
      { command: "port", args: ["ls"], projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => { throw new Error("unexpected"); },
        resolveServedProject: async () => "myproject",
        resolveDefaultPortTarget: () => ({ kind: "branch", name: "feature/search" }),
        resolveWorktreeId: async (_projectDir, branch) => (branch === "feature/search" ? "wt_search" : "wt_unknown"),
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toEqual([
      "web          4100   running",
      "api          4101   idle",
      "oauth        4102   idle    kept",
    ]);
  });
  describe("default target", () => {
    const originalWorktreeId = process.env.WEBMUX_WORKTREE_ID;
    const originalBranch = process.env.WEBMUX_BRANCH;
    let repoDir: string | null = null;

    afterEach(async () => {
      if (originalWorktreeId === undefined) delete process.env.WEBMUX_WORKTREE_ID;
      else process.env.WEBMUX_WORKTREE_ID = originalWorktreeId;
      if (originalBranch === undefined) delete process.env.WEBMUX_BRANCH;
      else process.env.WEBMUX_BRANCH = originalBranch;
      if (repoDir) await rm(repoDir, { recursive: true, force: true });
      repoDir = null;
    });

    let resolved: string[] = [];
    async function runPort(args: string[], projectDir: string): Promise<{ exitCode: number; calls: string[]; stdout: string[] }> {
      resolved = [];
      const calls: string[] = [];
      stubFetch(async (input: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push(`${method} ${String(input)}`);
        if (method === "GET") return Response.json({ ports: [] });
        if (method === "DELETE") return Response.json({ ok: true });
        return Response.json({ label: "web", port: 4100, keep: false });
      });
      const stdout: string[] = [];
      const exitCode = await runWorktreeCommand(
        { command: "port", args, projectDir, port: 5111 },
        {
          createRuntime: () => { throw new Error("unexpected"); },
          resolveServedProject: async () => "myproject",
          resolveWorktreeId: async (dir, branch) => {
            resolved.push(`${dir} ${branch}`);
            return `wt_${branch.replace("/", "_")}`;
          },
          stdout: (msg) => stdout.push(msg),
        },
      );
      return { exitCode, calls, stdout };
    }

    it("addresses the agent's worktree by $WEBMUX_WORKTREE_ID, ignoring a stale $WEBMUX_BRANCH", async () => {
      process.env.WEBMUX_WORKTREE_ID = "wt_search";
      process.env.WEBMUX_BRANCH = "feature/renamed-away";
      const base = "http://localhost:5111/api/projects/myproject/worktrees/wt_search/ports";

      const registered = await runPort(["web"], "/repo");
      expect(registered.exitCode).toBe(0);
      expect(registered.calls).toEqual([`POST ${base}`]);
      expect(registered.stdout).toEqual(["4100"]);
      expect((await runPort(["ls"], "/repo")).calls).toEqual([`GET ${base}`]);
      const removed = await runPort(["rm", "web"], "/repo");
      expect(removed.calls).toEqual([`DELETE ${base}/web`]);
      expect(removed.stdout).toEqual(["Released web"]);
      expect(resolved).toEqual([]);
    });

    it("resolves an explicit --worktree branch to its id, even inside an agent pane", async () => {
      process.env.WEBMUX_WORKTREE_ID = "wt_search";
      const { calls } = await runPort(["web", "--worktree", "feature/other"], "/repo");
      expect(resolved).toEqual(["/repo feature/other"]);
      expect(calls).toEqual(["POST http://localhost:5111/api/projects/myproject/worktrees/wt_feature_other/ports"]);
      const removed = await runPort(["rm", "web", "--worktree", "feature/other"], "/repo");
      expect(removed.stdout).toEqual(["Released web in feature/other"]);
    });

    it("falls back to the current git branch outside an agent pane", async () => {
      delete process.env.WEBMUX_WORKTREE_ID;
      delete process.env.WEBMUX_BRANCH;
      repoDir = await mkdtemp(join(tmpdir(), "webmux-port-target-"));
      const git = (...args: string[]): void => {
        const result = Bun.spawnSync(["git", ...args], { cwd: repoDir!, stdout: "ignore", stderr: "ignore" });
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`);
      };
      git("init", "-q", "-b", "feature/local");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");

      const { calls } = await runPort(["ls"], repoDir);
      expect(resolved).toEqual([`${repoDir} feature/local`]);
      expect(calls).toEqual(["GET http://localhost:5111/api/projects/myproject/worktrees/wt_feature_local/ports"]);
    });
  });
});

describe("parseArtifactCommandArgs", () => {
  const x = { kind: "branch", name: "feature/x" } as const;
  const cwd = "/work/dir";

  it("registers a path resolved against cwd, optionally with a title", () => {
    expect(parseArtifactCommandArgs(["plan.md"], x, cwd))
      .toEqual({ action: "register", target: x, path: "/work/dir/plan.md" });
    expect(parseArtifactCommandArgs(["/abs/plan.md", "--title", "Plan sandbox"], x, cwd))
      .toEqual({ action: "register", target: x, path: "/abs/plan.md", title: "Plan sandbox" });
    expect(parseArtifactCommandArgs(["--title=T", "docs/a.html"], x, cwd))
      .toEqual({ action: "register", target: x, path: "/work/dir/docs/a.html", title: "T" });
  });

  it("treats ls and rm as reserved words, and ./ls as a file", () => {
    expect(parseArtifactCommandArgs(["ls"], x, cwd)).toEqual({ action: "list", target: x });
    expect(parseArtifactCommandArgs(["rm", "art_1"], x, cwd)).toEqual({ action: "remove", target: x, arg: "art_1" });
    expect(parseArtifactCommandArgs(["./ls"], x, cwd))
      .toEqual({ action: "register", target: x, path: "/work/dir/ls" });
  });

  it("targets --worktree over the default, and requires one of them", () => {
    expect(parseArtifactCommandArgs(["ls", "--worktree", "feature/y"], x, cwd))
      .toEqual({ action: "list", target: { kind: "branch", name: "feature/y" } });
    const id = { kind: "id", id: "wt_1" } as const;
    expect(parseArtifactCommandArgs(["ls"], id, cwd)).toEqual({ action: "list", target: id });
    expect(() => parseArtifactCommandArgs(["plan.md"], null, cwd)).toThrow("--worktree");
  });

  it("rejects bad input", () => {
    expect(() => parseArtifactCommandArgs([], x, cwd)).toThrow("<path>");
    expect(() => parseArtifactCommandArgs(["rm"], x, cwd)).toThrow("<id|path>");
    expect(() => parseArtifactCommandArgs(["rm", "a", "b"], x, cwd)).toThrow("Unexpected argument");
    expect(() => parseArtifactCommandArgs(["rm", "a", "--title", "T"], x, cwd)).toThrow("--title");
    expect(() => parseArtifactCommandArgs(["ls", "--title", "T"], x, cwd)).toThrow("no arguments");
    expect(() => parseArtifactCommandArgs(["ls", "extra"], x, cwd)).toThrow("no arguments");
    expect(() => parseArtifactCommandArgs(["a.md", "b.md"], x, cwd)).toThrow("Unexpected argument");
    expect(() => parseArtifactCommandArgs(["a.md", "--bogus"], x, cwd)).toThrow("Unknown option");
    expect(() => parseArtifactCommandArgs(["--title"], x, cwd)).toThrow();
  });

  it("returns null for --help and -h", () => {
    expect(parseArtifactCommandArgs(["--help"], null, cwd)).toBeNull();
    expect(parseArtifactCommandArgs(["-h"], null, cwd)).toBeNull();
  });

  it("accepts --worktree=<branch>", () => {
    expect(parseArtifactCommandArgs(["ls", "--worktree=feature/y"], null, cwd))
      .toEqual({ action: "list", target: { kind: "branch", name: "feature/y" } });
  });
});

describe("findArtifactByIdOrPath", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "webmux-artifact-find-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("matches by id, then by realpath, then by the path as typed when the file is gone", async () => {
    const real = await realpath(dir);
    await Bun.write(join(real, "plan.md"), "# plan");
    await symlink(join(real, "plan.md"), join(real, "link.md"));
    const artifacts = [
      { id: "art_1", path: join(real, "plan.md") },
      { id: "byid", path: "/elsewhere/x.md" },
      { id: "art_gone", path: join(real, "gone.md") },
    ];
    expect(findArtifactByIdOrPath(artifacts, "byid", real)?.id).toBe("byid");
    expect(findArtifactByIdOrPath(artifacts, "link.md", real)?.id).toBe("art_1");
    expect(findArtifactByIdOrPath(artifacts, "gone.md", real)?.id).toBe("art_gone");
    expect(findArtifactByIdOrPath(artifacts, "nope.md", real)).toBeUndefined();
  });

  it("throws when the argument is an id and the path of different artifacts", async () => {
    const real = await realpath(dir);
    await Bun.write(join(real, "plan.md"), "# plan");
    const artifacts = [
      { id: "plan.md", path: "/elsewhere/x.md" },
      { id: "art_1", path: join(real, "plan.md") },
    ];
    expect(() => findArtifactByIdOrPath(artifacts, "plan.md", real))
      .toThrow('Ambiguous: "plan.md" is artifact plan.md and the path of artifact art_1; pass the id or ./plan.md');
    expect(findArtifactByIdOrPath([{ id: "plan.md", path: join(real, "plan.md") }], "plan.md", real)?.id).toBe("plan.md");
  });

  it("matches a deleted file under a symlinked directory", async () => {
    const real = await realpath(dir);
    await mkdir(join(real, "target"));
    await symlink(join(real, "target"), join(real, "linkdir"));
    const artifacts = [{ id: "art_gone", path: join(real, "target", "gone.md") }];
    expect(findArtifactByIdOrPath(artifacts, "linkdir/gone.md", real)?.id).toBe("art_gone");
  });
});

describe("runWorktreeCommand artifact", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const artifact = (over: Record<string, unknown> = {}) => ({
    id: "plan", path: "/work/plan.md", title: "Plan", kind: "markdown", createdAt: "", updatedAt: "",
    exists: true, mtimeMs: 1, size: 1, ...over,
  });

  async function runArtifact(
    args: string[],
    overrides: Partial<Parameters<typeof runWorktreeCommand>[1]> = {},
  ): Promise<{ exitCode: number; stdout: string[]; stderr: string[] }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runWorktreeCommand(
      { command: "artifact", args, projectDir: "/repo", port: 5111 },
      {
        createRuntime: () => { throw new Error("unexpected"); },
        resolveServedProject: async () => "myproject",
        resolveDefaultPortTarget: () => ({ kind: "branch", name: "feature/search" }),
        resolveWorktreeId: async (_projectDir, branch) => (branch === "feature/search" ? "wt_search" : "wt_unknown"),
        cwd: "/work",
        stdout: (msg) => stdout.push(msg),
        stderr: (msg) => stderr.push(msg),
        ...overrides,
      },
    );
    return { exitCode, stdout, stderr };
  }

  const base = "http://localhost:5111/api/projects/myproject/worktrees/wt_search/artifacts";

  it("prints only the artifact id when registering, sending the absolute path and title", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    stubFetch(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init! });
      return Response.json(artifact());
    });

    const { exitCode, stdout } = await runArtifact(["plan.md", "--title", "Plan"]);

    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["plan"]);
    expect(calls[0].url).toBe(base);
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ path: "/work/plan.md", title: "Plan" });
  });

  it("lists artifacts, flagging missing files", async () => {
    stubFetch(async () => Response.json({
      artifacts: [artifact(), artifact({ id: "old", kind: "text", title: "Old", path: "/work/old.txt", exists: false })],
    }));

    const { exitCode, stdout } = await runArtifact(["ls"]);

    expect(exitCode).toBe(0);
    expect(stdout).toEqual([
      `${"plan".padEnd(12)} ${"markdown".padEnd(8)} Plan  /work/plan.md`,
      `${"old".padEnd(12)} ${"text".padEnd(8)} Old  /work/old.txt (missing)`,
    ]);
  });

  it("removes by id or by path and reports unknown artifacts", async () => {
    const calls: string[] = [];
    stubFetch(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${String(input)}`);
      if (method === "DELETE") return Response.json({ ok: true });
      return Response.json({ artifacts: [artifact()] });
    });

    const byId = await runArtifact(["rm", "plan"]);
    expect(byId.stdout).toEqual(["Removed plan"]);
    const byPath = await runArtifact(["rm", "plan.md"]);
    expect(byPath.stdout).toEqual(["Removed plan"]);
    expect(calls).toEqual([
      `GET ${base}`, `DELETE ${base}/plan`,
      `GET ${base}`, `DELETE ${base}/plan`,
    ]);

    const missing = await runArtifact(["rm", "nope.md"]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toEqual(["Error: No artifact matches: nope.md"]);
  });

  it("exits 1 with the server message when registering fails", async () => {
    stubFetch(async () => Response.json({ error: "File not found: /work/plan.md" }, { status: 404 }));
    const { exitCode, stderr } = await runArtifact(["plan.md"]);
    expect(exitCode).toBe(1);
    expect(stderr.join("\n")).toContain("File not found: /work/plan.md");
  });

  it("resolves --worktree through resolveWorktreeId", async () => {
    const urls: string[] = [];
    const resolved: string[] = [];
    stubFetch(async (input: string | URL | Request) => {
      urls.push(String(input));
      return Response.json({ artifacts: [] });
    });
    await runArtifact(["ls", "--worktree", "feature/y"], {
      resolveWorktreeId: async (_projectDir, branch) => { resolved.push(branch); return "wt_y"; },
    });
    expect(resolved).toEqual(["feature/y"]);
    expect(urls[0]).toContain("/worktrees/wt_y/artifacts");
  });

  it("skips resolveWorktreeId for an id target", async () => {
    const urls: string[] = [];
    stubFetch(async (input: string | URL | Request) => {
      urls.push(String(input));
      return Response.json({ artifacts: [] });
    });
    const { exitCode } = await runArtifact(["ls"], {
      resolveDefaultPortTarget: () => ({ kind: "id", id: "wt_direct" }),
      resolveWorktreeId: async () => { throw new Error("should not be called"); },
    });
    expect(exitCode).toBe(0);
    expect(urls[0]).toContain("/worktrees/wt_direct/artifacts");
  });

  it("prints usage for --help", async () => {
    const { exitCode, stdout } = await runArtifact(["--help"]);
    expect(exitCode).toBe(0);
    expect(stdout[0]).toContain("webmux artifact <path>");
  });
});
