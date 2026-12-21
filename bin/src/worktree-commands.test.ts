import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorktreeTmuxTarget } from "../../backend/src/adapters/tmux";
import type { ProjectWorktreeSnapshot, TmuxTarget, WorktreeCreationPhase } from "@webmux/api-contract";
import {
  findArtifactByIdOrPath,
  parseAddCommandArgs,
  parseArtifactCommandArgs,
  parseBranchCommandArgs,
  parseLabelCommandArgs,
  parseListCommandArgs,
  parseModeCommandArgs,
  parsePaneCommandArgs,
  parsePortCommandArgs,
  parseSendCommandArgs,
  formatWorktreeDetails,
  listNotices,
  runWorktreeCommand,
  selectWorktrees,
  type ParsedAddCommand,
  type ParsedListCommand,
  type ParsedSendCommand,
  type WorktreeDetails,
} from "./worktree-commands";

/** Replace `globalThis.fetch`, keeping Bun's `fetch.preconnect` so the stub is a full `typeof fetch`. */
function stubFetch(impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): void {
  globalThis.fetch = Object.assign(impl, { preconnect: globalThis.fetch.preconnect });
}

const PROJECT_API_BASE = "http://localhost:5111/api/projects/myproject";

interface ProjectApiCall {
  call: string;
  body?: unknown;
}

/** Stub the served project's HTTP API. `GET /worktrees` serves `worktrees` (default `feature/search`) and is not
 *  recorded; every other request is recorded as `METHOD /path` and answered by `respond`. */
function stubProjectApi(
  respond: (call: string, body: unknown) => Response = () => Response.json({ ok: true }),
  worktrees: Array<Record<string, unknown>> = [{ id: "wt_search", branch: "feature/search" }],
): ProjectApiCall[] {
  const calls: ProjectApiCall[] = [];
  stubFetch(async (input, init) => {
    if (!String(input).startsWith(PROJECT_API_BASE))
      throw new Error(`Unexpected request outside ${PROJECT_API_BASE}: ${String(input)}`);
    const call = `${init?.method ?? "GET"} ${String(input).slice(PROJECT_API_BASE.length)}`;
    if (call === "GET /worktrees") {
      return Response.json({
        worktrees: worktrees.map((worktree) => ({
          ...worktree,
          tabs: [{ tabId: "root", label: "Main" }],
          activeTabId: "root",
        })),
      });
    }
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ call, ...(body === undefined ? {} : { body }) });
    return respond(call, body);
  });
  return calls;
}

function snapshot(branch: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `wt_${branch}`,
    branch,
    label: null,
    managed: true,
    archived: false,
    profile: "default",
    agentName: "codex",
    mux: false,
    ...overrides,
  };
}

function typedSnapshot(branch: string, overrides: Partial<ProjectWorktreeSnapshot> = {}): ProjectWorktreeSnapshot {
  return {
    id: `wt_${branch}`,
    branch,
    label: null,
    path: `/repo/${branch}`,
    dir: branch,
    managed: true,
    archived: false,
    profile: "default",
    agentName: "codex",
    agentLabel: null,
    agentTerminalStale: false,
    mux: false,
    dirty: false,
    unpushed: false,
    paneCount: 0,
    status: "closed",
    elapsed: "",
    services: [],
    prs: [],
    linearIssue: null,
    creation: null,
    tabs: [],
    activeTabId: null,
    agentMode: "terminal",
    agentWaiting: false,
    ...overrides,
  };
}

function tmuxTargetFor(branch: string): TmuxTarget {
  return buildWorktreeTmuxTarget("/repo", branch);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function createdResponse(branches: string[]) {
  return {
    worktrees: branches.map((branch, index) => ({
      worktreeId: `wt-${index + 1}`,
      branch,
      tmux: tmuxTargetFor(branch),
    })),
  };
}

/** Stub the served project's API for `add`. Each `GET /project` serves the next of `phases` for the worktree id the
 *  create request carries (`naming_branch` as a pending creation); `POST /worktrees` is recorded and answered by
 *  `respond` once every phase has been served. Snapshot polls are not recorded. */
function stubCreateApi(
  phases: WorktreeCreationPhase[],
  respond: () => Response = () => Response.json(createdResponse(["feature/search"]), { status: 201 }),
): ProjectApiCall[] {
  const calls: ProjectApiCall[] = [];
  let worktreeId: string | null = null;
  let served = 0;
  const { promise: allServed, resolve: markAllServed } = Promise.withResolvers<void>();
  if (phases.length === 0) markAllServed();
  stubFetch(async (input, init) => {
    const call = `${init?.method ?? "GET"} ${String(input).slice(PROJECT_API_BASE.length)}`;
    if (call === "GET /project") {
      const phase = worktreeId ? phases[served] : undefined;
      if (phase) served++;
      if (served === phases.length) markAllServed();
      return Response.json({
        project: { name: "repo", mainBranch: "main" },
        worktrees: phase && phase !== "naming_branch" ? [{ id: worktreeId, branch: "b", creation: { phase } }] : [],
        pendingCreations: phase === "naming_branch" ? [{ id: worktreeId, phase }] : [],
        notifications: [],
      });
    }
    const body = JSON.parse(String(init?.body));
    calls.push({ call, body });
    worktreeId = body.worktreeId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`stubCreateApi: only ${served}/${phases.length} phases were polled`)),
        2000,
      );
    });
    await Promise.race([allServed, stalled]).finally(() => clearTimeout(timer));
    return respond();
  });
  return calls;
}

const SEARCH_TMUX_TARGET: TmuxTarget = { session: "webmux-repo", windowTarget: "=webmux-repo:=wm-feature/search" };

describe("selectWorktrees / listNotices", () => {
  const worktree = (branch: string, archived: boolean): ProjectWorktreeSnapshot => typedSnapshot(branch, { archived });
  const list = (worktrees: ProjectWorktreeSnapshot[], options: ParsedListCommand) => {
    const shown = selectWorktrees(worktrees, options);
    return {
      branches: shown.map(({ branch }) => branch),
      notices: listNotices(worktrees.length, shown.length, options),
    };
  };

  it("lists archived worktrees too, without a notice", () => {
    expect(
      list([worktree("live", false), worktree("old-a", true), worktree("old-b", true)], {
        search: "",
        allProjects: false,
      }),
    ).toEqual({
      branches: ["live", "old-a", "old-b"],
      notices: [],
    });
  });

  it("finds a worktree by the key of its Jira ticket, in any case", () => {
    const jiraIssue = { key: "ENG-123", url: "https://example.atlassian.net/browse/ENG-123", status: null };
    const worktrees = [typedSnapshot("my-login-work", { jiraIssue }), worktree("other", false)];
    expect(list(worktrees, { search: "eng-123", allProjects: false })).toEqual({
      branches: ["my-login-work"],
      notices: [],
    });
  });

  it("reports an empty search result", () => {
    expect(list([worktree("live", false)], { search: " zzz ", allProjects: false })).toEqual({
      branches: [],
      notices: ['No worktrees found for "zzz".'],
    });
  });

  it("reports that no worktree exists", () => {
    expect(list([], { search: "", allProjects: false }).notices).toEqual(["No worktrees found."]);
  });
});

describe("formatWorktreeDetails", () => {
  it("prints one key/value line per field, then one line per list entry, with - for empty values", () => {
    const details: WorktreeDetails = {
      ...typedSnapshot("feature/search", {
        status: "idle",
        mux: true,
        path: "/repo/wt",
        dirty: true,
        services: [{ name: "web", port: 3000, running: true }],
        prs: [
          {
            repo: "o/r",
            number: 12,
            state: "open",
            isDraft: false,
            reviewDecision: "none",
            url: "https://example.test/pr/12",
            updatedAt: "",
            ciStatus: "none",
            ciChecks: [],
            comments: [],
            stack: {
              number: 4,
              layers: [
                {
                  branch: "base",
                  number: 11,
                  url: "https://example.test/pr/11",
                  state: "merged",
                  isDraft: false,
                  reviewDecision: "none",
                  ciStatus: "none",
                },
                {
                  branch: "feature/search",
                  number: 12,
                  url: "https://example.test/pr/12",
                  state: "open",
                  isDraft: false,
                  reviewDecision: "none",
                  ciStatus: "none",
                },
              ],
            },
          },
        ],
      }),
      ports: [{ label: "web", port: 3000, keep: false, running: true }],
      artifacts: [
        {
          id: "a1",
          kind: "markdown",
          title: "Plan",
          path: "/repo/wt/plan.md",
          url: "http://localhost:5111/?artifact=a1#myproject/feature/search",
          createdAt: "",
          updatedAt: "",
          exists: true,
          mtimeMs: null,
          size: null,
        },
      ],
    };

    expect(formatWorktreeDetails(details)).toEqual([
      "id\twt_feature/search",
      "branch\tfeature/search",
      "label\t-",
      "status\tidle",
      "mux\ttrue",
      "path\t/repo/wt",
      "baseBranch\t-",
      "profile\tdefault",
      "agentName\tcodex",
      "agentMode\tterminal",
      "dirty\ttrue",
      "unpushed\tfalse",
      "archived\tfalse",
      "prs\t12\topen\thttps://example.test/pr/12",
      "stack\t12\topen\tfeature/search\thttps://example.test/pr/12",
      "stack\t11\tmerged\tbase\thttps://example.test/pr/11",
      "services\tweb\t3000\ttrue",
      "ports\tweb\t3000\tfalse\ttrue",
      "artifacts\ta1\tmarkdown\tPlan\t/repo/wt/plan.md\ttrue\thttp://localhost:5111/?artifact=a1#myproject/feature/search",
    ]);
  });
});

describe("parseModeCommandArgs", () => {
  it("reads the mode to switch to, or none to print the current one", () => {
    expect(parseModeCommandArgs(["feature/search"])).toEqual({ branch: "feature/search", interrupt: false });
    expect(parseModeCommandArgs(["feature/search", "terminal", "--interrupt"])).toEqual({
      branch: "feature/search",
      mode: "terminal",
      interrupt: true,
    });
    expect(parseModeCommandArgs(["--help"])).toBeNull();
  });

  it("rejects a missing worktree, an unknown mode, an extra argument and --interrupt without a mode", () => {
    expect(() => parseModeCommandArgs([])).toThrow();
    expect(() => parseModeCommandArgs(["feature/search", "tui"])).toThrow("Invalid mode: tui");
    expect(() => parseModeCommandArgs(["feature/search", "chat", "extra"])).toThrow("Unexpected argument: extra");
    expect(() => parseModeCommandArgs(["feature/search", "--interrupt"])).toThrow("--interrupt needs a mode");
  });
});

describe("parseAddCommandArgs", () => {
  it("parses the CLI add contract into the create request", () => {
    expect(
      parseAddCommandArgs([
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
      ]),
    ).toEqual({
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
      focus: false,
    } satisfies ParsedAddCommand);
  });

  it("parses --existing flag", () => {
    expect(parseAddCommandArgs(["feature/search", "--existing"])).toEqual({
      input: { branch: "feature/search", mode: "existing" },
      focus: false,
    });
  });

  it("parses --existing with other flags", () => {
    expect(parseAddCommandArgs(["feature/search", "--existing", "--agent", "claude", "--focus"])).toEqual({
      input: { branch: "feature/search", mode: "existing", agents: ["claude"] },
      focus: true,
    });
  });

  it("parses --focus and --no-focus, without focus by default", () => {
    expect(parseAddCommandArgs(["feature/search", "--focus"])?.focus).toBe(true);
    expect(parseAddCommandArgs(["feature/search", "--no-focus"])?.focus).toBe(false);
    expect(parseAddCommandArgs(["feature/search"])?.focus).toBe(false);
  });

  it("rejects --focus together with --no-focus and the removed --detach", () => {
    expect(() => parseAddCommandArgs(["feature/search", "--focus", "--no-focus"])).toThrow(
      "--focus and --no-focus cannot be used together",
    );
    expect(() => parseAddCommandArgs(["feature/search", "--detach"])).toThrow("Unknown option: --detach");
    expect(() => parseAddCommandArgs(["-d", "feature/search"])).toThrow("Unknown option: -d");
  });

  it("parses --mode and rejects a mode that is not chat or terminal", () => {
    expect(parseAddCommandArgs(["feature/search", "--mode", "chat"])?.input.agentMode).toBe("chat");
    expect(parseAddCommandArgs(["feature/search", "--mode=terminal"])?.input.agentMode).toBe("terminal");
    expect(parseAddCommandArgs(["feature/search"])?.input.agentMode).toBeUndefined();
    expect(() => parseAddCommandArgs(["feature/search", "--mode", "tui"])).toThrow("Invalid mode: tui");
  });

  it("parses repeated --agent flags", () => {
    expect(parseAddCommandArgs(["feature/search", "--agent=claude", "--agent", "gemini"])).toEqual({
      input: { branch: "feature/search", agents: ["claude", "gemini"] },
      focus: false,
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
      input: { fromLinear: { issueId: "ENG-12" } },
      focus: false,
    });
  });

  it("rejects malformed --from-linear values", () => {
    expect(() => parseAddCommandArgs(["--from-linear", "eng-1"])).toThrow(
      "--from-linear expects an issue id like ENG-123",
    );
  });

  it("parses --from-jira in any case, with a branch and instructions", () => {
    expect(parseAddCommandArgs(["--from-jira", "eng-123"])).toEqual({
      input: { fromJira: { issueKey: "ENG-123" } },
      focus: false,
    });
    expect(parseAddCommandArgs(["--from-jira=Web2-45", "my-upload-work", "--prompt", "Add tests"])?.input).toEqual({
      fromJira: { issueKey: "WEB2-45" },
      branch: "my-upload-work",
      prompt: "Add tests",
    });
  });

  it.each(["ENG", "ENG-", "123", "2ENG-1", "ENG-12x", "https://example.atlassian.net/browse/ENG-123", ""])(
    "rejects --from-jira %p",
    (value) => {
      expect(() => parseAddCommandArgs(["--from-jira", value])).toThrow(
        `--from-jira expects a ticket key like ENG-123 (got "${value}")`,
      );
    },
  );

  it("rejects --from-jira together with --from-linear", () => {
    expect(() => parseAddCommandArgs(["--from-jira", "ENG-123", "--from-linear", "ENG-123"])).toThrow(
      "--from-jira and --from-linear cannot be used together",
    );
  });

  it("takes the branch only as a positional argument", () => {
    expect(parseAddCommandArgs(["--from-linear", "ENG-12", "feat/override"])?.input).toEqual({
      branch: "feat/override",
      fromLinear: { issueId: "ENG-12" },
    });
    expect(() => parseAddCommandArgs(["--branch", "feat/override"])).toThrow("Unknown option: --branch");
    expect(() => parseAddCommandArgs(["a", "b"])).toThrow("Unexpected argument: b");
  });
});

describe("parseBranchCommandArgs", () => {
  it("accepts a worktree id as well as a branch", () => {
    expect(parseBranchCommandArgs(["8f14e45f-ceea-467f-a8d1-2b1c5e1f0a77"], "close")).toBe(
      "8f14e45f-ceea-467f-a8d1-2b1c5e1f0a77",
    );
    expect(parseBranchCommandArgs(["u-3fa9c1d2"], "remove")).toBe("u-3fa9c1d2");
  });

  it("parses the required branch argument", () => {
    expect(parseBranchCommandArgs(["feature/search"], "open")).toBe("feature/search");
  });

  it("skips empty arguments", () => {
    expect(parseBranchCommandArgs(["", "feature/search"], "open")).toBe("feature/search");
    expect(parseAddCommandArgs(["", "feature/search", ""])?.input).toEqual({ branch: "feature/search" });
  });

  it("returns null for help", () => {
    expect(parseBranchCommandArgs(["--help"], "open")).toBeNull();
  });

  it("rejects invalid worktree names", () => {
    expect(() => parseBranchCommandArgs(["feature..search"], "open")).toThrow("Invalid worktree name");
  });
});

describe("parseListCommandArgs", () => {
  it("parses the search filter", () => {
    expect(parseListCommandArgs(["--search", "search"])).toEqual({ search: "search", allProjects: false });
  });

  it("parses --all-projects alone and combined with a search filter", () => {
    expect(parseListCommandArgs(["--all-projects"])).toEqual({ search: "", allProjects: true });
    expect(parseListCommandArgs(["--search=fix", "--all-projects"])).toEqual({ search: "fix", allProjects: true });
  });

  it("returns null for help", () => {
    expect(parseListCommandArgs(["--help"])).toBeNull();
  });

  it("rejects the removed archive filters and positional arguments", () => {
    expect(() => parseListCommandArgs(["--all"])).toThrow("Unknown option: --all");
    expect(() => parseListCommandArgs(["--archived"])).toThrow("Unknown option: --archived");
    expect(() => parseListCommandArgs(["fix"])).toThrow("Unexpected argument: fix");
  });
});

describe("parseSendCommandArgs", () => {
  it("parses the worktree and --prompt", () => {
    expect(parseSendCommandArgs(["feature/search", "--prompt", "Fix the bug"])).toEqual({
      branch: "feature/search",
      text: "Fix the bug",
    } satisfies ParsedSendCommand);
  });

  it("parses --preamble", () => {
    expect(
      parseSendCommandArgs(["feature/search", "--prompt", "Fix the bug", "--preamble", "You are a helpful assistant"]),
    ).toEqual({
      branch: "feature/search",
      text: "Fix the bug",
      preamble: "You are a helpful assistant",
    });
  });

  it("keeps - for the stdin step", () => {
    expect(parseSendCommandArgs(["feature/search", "--prompt", "-"])?.text).toBe("-");
  });

  it("returns null for help", () => {
    expect(parseSendCommandArgs(["--help"])).toBeNull();
  });

  it("parses --steer and --queue, one at a time", () => {
    expect(parseSendCommandArgs(["feature/search", "--prompt", "a", "--steer"])?.mode).toBe("steer");
    expect(parseSendCommandArgs(["feature/search", "--prompt", "a", "--queue"])?.mode).toBe("queue");
    expect(() => parseSendCommandArgs(["feature/search", "--prompt", "a", "--steer", "--queue"])).toThrow(
      "Cannot use --steer with --queue",
    );
  });

  it("throws on missing branch", () => {
    expect(() => parseSendCommandArgs([])).toThrow("Missing required argument: <worktree>");
  });

  it("throws on missing or empty prompt", () => {
    expect(() => parseSendCommandArgs(["feature/search"])).toThrow("Missing required option: --prompt");
    expect(() => parseSendCommandArgs(["feature/search", "--prompt", "  "])).toThrow("--prompt cannot be empty");
  });

  it("throws on invalid branch name", () => {
    expect(() => parseSendCommandArgs(["feature..search", "--prompt", "Fix it"])).toThrow("Invalid worktree name");
  });

  it("rejects a positional prompt and a repeated --prompt", () => {
    expect(() => parseSendCommandArgs(["feature/search", "Fix the bug", "--prompt", "other"])).toThrow(
      "Unexpected argument: Fix the bug",
    );
    expect(() => parseSendCommandArgs(["feature/search", "--prompt", "a", "--prompt", "b"])).toThrow(
      "Cannot use --prompt more than once",
    );
  });
});

describe("parseLabelCommandArgs", () => {
  it("parses the worktree and --text", () => {
    expect(parseLabelCommandArgs(["feature/search", "--text", " Search ranking "])).toEqual({
      branch: "feature/search",
      label: " Search ranking ",
    });
  });

  it("parses --clear", () => {
    expect(parseLabelCommandArgs(["feature/search", "--clear"])).toEqual({
      branch: "feature/search",
      label: null,
    });
  });

  it("returns null for help", () => {
    expect(parseLabelCommandArgs(["--help"])).toBeNull();
  });

  it("requires exactly one of --text and --clear", () => {
    expect(() => parseLabelCommandArgs(["feature/search"])).toThrow("Missing required option: --text or --clear");
    expect(() => parseLabelCommandArgs(["feature/search", "--clear", "--text", "Search"])).toThrow(
      "Cannot use --clear with --text",
    );
    expect(() => parseLabelCommandArgs(["feature/search", "--text", " "])).toThrow("--text cannot be empty");
  });

  it("rejects positional label words and the removed --label", () => {
    expect(() => parseLabelCommandArgs(["feature/search", "Search", "ranking"])).toThrow("Unexpected argument: Search");
    expect(() => parseLabelCommandArgs(["feature/search", "--label", "Search"])).toThrow("Unknown option: --label");
  });
});

describe("runWorktreeCommand", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const addDeps = (out: { stdout: string[]; stderr: string[]; switchCalls: TmuxTarget[] }) => ({
    resolveServedProject: async () => "myproject",
    stdout: (message: string) => out.stdout.push(message),
    stderr: (message: string) => out.stderr.push(message),
    switchToTmuxWindow: (target: TmuxTarget) => out.switchCalls.push(target),
    creationPollIntervalMs: 1,
  });

  const runAdd = async (args: string[]) => {
    const out = { stdout: [] as string[], stderr: [] as string[], switchCalls: [] as TmuxTarget[] };
    const exitCode = await runWorktreeCommand({ command: "add", args, projectDir: "/repo", port: 5111 }, addDeps(out));
    return { exitCode, ...out };
  };

  it("creates the worktree through the API with a client-chosen id and switches to its tmux target", async () => {
    const calls = stubCreateApi([]);

    const { exitCode, stdout, stderr, switchCalls } = await runAdd([
      "feature/search",
      "--base",
      "release/base",
      "--agent",
      "codex",
      "--env",
      "FOO=bar",
      "--focus",
    ]);

    expect(exitCode).toBe(0);
    expect(calls).toEqual([
      {
        call: "POST /worktrees",
        body: {
          branch: "feature/search",
          baseBranch: "release/base",
          agents: ["codex"],
          envOverrides: { FOO: "bar" },
          worktreeId: expect.stringMatching(UUID_PATTERN),
        },
      },
    ]);
    expect(stdout).toEqual(["Created worktree feature/search"]);
    expect(stderr).toEqual([]);
    expect(switchCalls).toEqual([tmuxTargetFor("feature/search")]);
  });

  it("prints each polled creation phase of add once (best-effort progress)", async () => {
    stubCreateApi(["naming_branch", "naming_branch", "creating_worktree", "starting_session", "starting_session"], () =>
      Response.json(createdResponse(["fix-login-flow"]), { status: 201 }),
    );

    const { exitCode, stdout } = await runAdd(["--prompt", "Fix the login flow"]);

    expect(exitCode).toBe(0);
    expect(stdout).toEqual([
      "Naming branch",
      "Creating worktree",
      "Starting session",
      "Created worktree fix-login-flow",
    ]);
  });

  it("reads the initial prompt from stdin with --prompt -", async () => {
    const calls = stubCreateApi([]);
    const out = { stdout: [] as string[], stderr: [] as string[], switchCalls: [] as TmuxTarget[] };

    const exitCode = await runWorktreeCommand(
      { command: "add", args: ["feature/search", "--prompt", "-"], projectDir: "/repo", port: 5111 },
      { ...addDeps(out), readStdin: async () => "Fix the search\nranking\n" },
    );

    expect(exitCode).toBe(0);
    expect(calls.map(({ body }) => body)).toEqual([
      { branch: "feature/search", prompt: "Fix the search\nranking", worktreeId: expect.stringMatching(UUID_PATTERN) },
    ]);
  });

  it("sends --profile and --prompt in the create request", async () => {
    const calls = stubCreateApi([]);

    const { exitCode } = await runAdd(["feature/search", "--profile", "full", "--prompt", "Fix it"]);

    expect(exitCode).toBe(0);
    expect(calls.map(({ body }) => body)).toEqual([
      { branch: "feature/search", profile: "full", prompt: "Fix it", worktreeId: expect.stringMatching(UUID_PATTERN) },
    ]);
  });

  it("keeps following the creation when the request's connection drops, then hints at webmux open", async () => {
    let worktreeId: string | null = null;
    let polls = 0;
    stubFetch(async (input, init) => {
      const call = `${init?.method ?? "GET"} ${String(input).slice(PROJECT_API_BASE.length)}`;
      if (call === "GET /project") {
        polls++;
        const creation = polls < 3 ? { phase: "starting_session" } : null;
        return Response.json({
          project: { name: "repo", mainBranch: "main" },
          worktrees: worktreeId ? [{ id: worktreeId, branch: "feature/search", creation, mux: creation === null }] : [],
          pendingCreations: [],
          notifications: [],
        });
      }
      worktreeId = JSON.parse(String(init?.body)).worktreeId;
      throw Object.assign(new Error("The socket connection was closed unexpectedly."), { code: "ConnectionClosed" });
    });

    const { exitCode, stdout, stderr, switchCalls } = await runAdd(["feature/search", "--focus"]);

    expect(exitCode).toBe(0);
    expect(stdout.slice(-2)).toEqual(["Created worktree feature/search", "Run webmux open feature/search"]);
    expect(stderr).toEqual([]);
    expect(switchCalls).toEqual([]);
  });

  it("follows a chat-mode creation, which ends without a window, when the request's connection drops", async () => {
    let worktreeId: string | null = null;
    stubFetch(async (input, init) => {
      const call = `${init?.method ?? "GET"} ${String(input).slice(PROJECT_API_BASE.length)}`;
      if (call === "GET /project") {
        return Response.json({
          project: { name: "repo", mainBranch: "main" },
          worktrees: worktreeId
            ? [{ id: worktreeId, branch: "feature/search", creation: null, mux: false, agentMode: "chat" }]
            : [],
          pendingCreations: [],
          notifications: [],
        });
      }
      worktreeId = JSON.parse(String(init?.body)).worktreeId;
      throw Object.assign(new Error("The socket connection was closed unexpectedly."), { code: "ConnectionClosed" });
    });

    const { exitCode, stdout } = await runAdd(["feature/search", "--mode", "chat"]);

    expect(exitCode).toBe(0);
    expect(stdout.at(-1)).toBe("Created worktree feature/search");
  });

  it("sends add --existing with mode existing", async () => {
    const calls = stubCreateApi([], () => Response.json(createdResponse(["feature/remote-branch"]), { status: 201 }));

    const { exitCode, stdout } = await runAdd(["feature/remote-branch", "--existing"]);

    expect(exitCode).toBe(0);
    expect(calls.map(({ body }) => body)).toEqual([
      { branch: "feature/remote-branch", mode: "existing", worktreeId: expect.stringMatching(UUID_PATTERN) },
    ]);
    expect(stdout).toEqual(["Created worktree feature/remote-branch"]);
  });

  it("does not switch tmux on add unless --focus is passed", async () => {
    stubCreateApi([]);

    const { exitCode, stdout, switchCalls } = await runAdd(["feature/search"]);

    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["Created worktree feature/search"]);
    expect(switchCalls).toEqual([]);
  });

  it("rejects add --focus --no-focus before calling the API", async () => {
    const calls = stubCreateApi([]);

    const { exitCode, stderr } = await runAdd(["feature/search", "--focus", "--no-focus"]);

    expect(exitCode).toBe(2);
    expect(calls).toEqual([]);
    expect(stderr[0]).toBe("error: --focus and --no-focus cannot be used together");
  });

  it("sends repeated --agent flags and switches to the primary worktree", async () => {
    const calls = stubCreateApi([], () =>
      Response.json(createdResponse(["claude/feature/search", "codex/feature/search"]), { status: 201 }),
    );

    const { exitCode, stdout, switchCalls } = await runAdd([
      "feature/search",
      "--agent=claude",
      "--agent=codex",
      "--focus",
    ]);

    expect(exitCode).toBe(0);
    expect(calls.map(({ body }) => body)).toEqual([
      { branch: "feature/search", agents: ["claude", "codex"], worktreeId: expect.stringMatching(UUID_PATTERN) },
    ]);
    expect(stdout).toEqual(["Created worktree claude/feature/search", "Created worktree codex/feature/search"]);
    expect(switchCalls).toEqual([tmuxTargetFor("claude/feature/search")]);
  });

  it("lets the server resolve add --from-linear, keeping an explicit branch", async () => {
    const calls = stubCreateApi([], () => Response.json(createdResponse(["feat/override"]), { status: 201 }));

    const { exitCode, stdout } = await runAdd(["--from-linear", "ENG-12", "feat/override"]);

    expect(exitCode).toBe(0);
    expect(calls.map(({ body }) => body)).toEqual([
      { fromLinear: { issueId: "ENG-12" }, branch: "feat/override", worktreeId: expect.stringMatching(UUID_PATTERN) },
    ]);
    expect(stdout).toEqual(["Resolving Linear issue ENG-12...", "Created worktree feat/override"]);
  });

  it("lets the server resolve add --from-jira, with progress on stderr", async () => {
    const calls = stubCreateApi(["creating_worktree"], () =>
      Response.json(createdResponse(["my-login-work"]), { status: 201 }),
    );

    const { exitCode, stdout, stderr } = await runAdd([
      "--from-jira",
      "eng-123",
      "my-login-work",
      "--prompt",
      "Add tests",
    ]);

    expect(exitCode).toBe(0);
    expect(calls).toEqual([
      {
        call: "POST /worktrees",
        body: {
          fromJira: { issueKey: "ENG-123" },
          branch: "my-login-work",
          prompt: "Add tests",
          worktreeId: expect.stringMatching(UUID_PATTERN),
        },
      },
    ]);
    expect(stdout).toEqual(["Created worktree my-login-work"]);
    expect(stderr).toEqual(["Resolving Jira ticket ENG-123...", "Creating worktree"]);
  });

  it("prints the server's message as is when a Jira lookup fails, and creates on a retry", async () => {
    const message = "The webmux server is not signed in to Jira. Run `acli jira auth login --web`, then try again.";
    stubCreateApi([], () => Response.json({ error: message }, { status: 503 }));
    const failed = await runAdd(["--from-jira", "ENG-123"]);
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout).toEqual([]);
    expect(failed.stderr).toEqual(["Resolving Jira ticket ENG-123...", `error: ${message}`]);

    stubCreateApi([], () => Response.json(createdResponse(["ENG-123-fix-login"]), { status: 201 }));
    const retried = await runAdd(["--from-jira", "ENG-123"]);
    expect(retried.exitCode).toBe(0);
    expect(retried.stdout).toEqual(["Created worktree ENG-123-fix-login"]);
  });

  it("rejects add --from-jira --from-linear before calling the API", async () => {
    const calls = stubCreateApi([]);

    const { exitCode, stderr } = await runAdd(["--from-jira", "ENG-123", "--from-linear", "ENG-123"]);

    expect(exitCode).toBe(2);
    expect(calls).toEqual([]);
    expect(stderr[0]).toBe("error: --from-jira and --from-linear cannot be used together");
  });

  it("prints the server error when add fails", async () => {
    stubCreateApi(["naming_branch"], () =>
      Response.json({ error: "Linear seed lookup failed: Issue not found" }, { status: 404 }),
    );

    const { exitCode, stdout, stderr, switchCalls } = await runAdd(["--from-linear", "ENG-12"]);

    expect(exitCode).toBe(3);
    expect(stdout).toEqual(["Resolving Linear issue ENG-12...", "Naming branch"]);
    expect(stderr).toEqual(["error: Linear seed lookup failed: Issue not found"]);
    expect(switchCalls).toEqual([]);
  });

  it("opens the worktree through the API and switches to the returned tmux target", async () => {
    const calls = stubProjectApi(() => Response.json({ ok: true, tmux: SEARCH_TMUX_TARGET }));
    const stdout: string[] = [];
    const switchCalls: TmuxTarget[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "open", args: ["feature/search"], projectDir: "/repo", port: 5111 },
      {
        resolveServedProject: async () => "myproject",
        stdout: (message) => stdout.push(message),
        switchToTmuxWindow: (target) => switchCalls.push(target),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ call: "POST /worktrees/wt_search/open", body: {} }]);
    expect(stdout).toEqual(["Opened worktree feature/search"]);
    expect(switchCalls).toEqual([SEARCH_TMUX_TARGET]);
  });

  it("opens without switching tmux with --no-focus, and rejects --focus together with it", async () => {
    const calls = stubProjectApi(() => Response.json({ ok: true, tmux: SEARCH_TMUX_TARGET }));
    const switchCalls: TmuxTarget[] = [];
    const stderr: string[] = [];
    const deps = {
      resolveServedProject: async () => "myproject",
      stdout: () => {},
      stderr: (message: string) => stderr.push(message),
      switchToTmuxWindow: (target: TmuxTarget) => switchCalls.push(target),
    };

    expect(
      await runWorktreeCommand(
        { command: "open", args: ["feature/search", "--no-focus"], projectDir: "/repo", port: 5111 },
        deps,
      ),
    ).toBe(0);
    expect(calls).toEqual([{ call: "POST /worktrees/wt_search/open", body: {} }]);
    expect(switchCalls).toEqual([]);

    expect(
      await runWorktreeCommand(
        { command: "open", args: ["feature/search", "--focus", "--no-focus"], projectDir: "/repo", port: 5111 },
        deps,
      ),
    ).toBe(2);
    expect(calls).toHaveLength(1);
    expect(stderr[0]).toBe("error: --focus and --no-focus cannot be used together");
  });

  it("reports a missing worktree whose branch contains 'fetch' as not found, not as a connection error", async () => {
    stubProjectApi();
    const stderr: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "close", args: ["fix/prefetch-cache"], projectDir: "/repo", port: 5111 },
      {
        resolveServedProject: async () => "myproject",
        stderr: (message) => stderr.push(message),
      },
    );

    expect(exitCode).toBe(3);
    expect(stderr).toEqual(["error: Worktree not found: fix/prefetch-cache"]);
  });

  it("closes the worktree through the API", async () => {
    const calls = stubProjectApi();
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "close", args: ["feature/search"], projectDir: "/repo", port: 5111 },
      {
        resolveServedProject: async () => "myproject",
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ call: "POST /worktrees/wt_search/close" }]);
    expect(stdout).toEqual(["Closed worktree feature/search"]);
  });

  it("removes the worktree through the API without force and reports the branch deletion", async () => {
    const calls = stubProjectApi(() => Response.json({ ok: true, branchDeleted: true }));
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "remove", args: ["feature/search"], projectDir: "/repo", port: 5111 },
      {
        resolveServedProject: async () => "myproject",
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ call: "DELETE /worktrees/wt_search", body: { force: false, keepBranch: false } }]);
    expect(stdout).toEqual(["Removed worktree feature/search and deleted its branch"]);
  });

  it("passes --force and --keep-branch to the remove request", async () => {
    const calls = stubProjectApi(() => Response.json({ ok: true, branchDeleted: false }));
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "remove", args: ["feature/search", "--force", "--keep-branch"], projectDir: "/repo", port: 5111 },
      { resolveServedProject: async () => "myproject", stdout: (message) => stdout.push(message) },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ call: "DELETE /worktrees/wt_search", body: { force: true, keepBranch: true } }]);
    expect(stdout).toEqual(["Removed worktree feature/search and kept its branch"]);
  });

  it("sets a worktree label through the API", async () => {
    const calls = stubProjectApi(() => Response.json({ ok: true, label: "Search ranking" }));
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "label", args: ["feature/search", "--text", "Search ranking"], projectDir: "/repo", port: 5111 },
      {
        resolveServedProject: async () => "myproject",
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ call: "PUT /worktrees/wt_search/label", body: { label: "Search ranking" } }]);
    expect(stdout).toEqual(['Labeled worktree feature/search as "Search ranking"']);
  });

  it("reads the label from stdin with --text -", async () => {
    const calls = stubProjectApi(() => Response.json({ ok: true, label: "From stdin" }));

    const exitCode = await runWorktreeCommand(
      { command: "label", args: ["feature/search", "--text", "-"], projectDir: "/repo", port: 5111 },
      { resolveServedProject: async () => "myproject", stdout: () => {}, readStdin: async () => "From stdin\n" },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ call: "PUT /worktrees/wt_search/label", body: { label: "From stdin" } }]);
  });

  it("rejects an empty label read from stdin before calling the API", async () => {
    const calls = stubProjectApi();
    const stderr: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "label", args: ["feature/search", "--text", "-"], projectDir: "/repo", port: 5111 },
      {
        resolveServedProject: async () => "myproject",
        stderr: (message) => stderr.push(message),
        readStdin: async () => "\n",
      },
    );

    expect(exitCode).toBe(2);
    expect(calls).toEqual([]);
    expect(stderr[0]).toBe("error: --text cannot be empty");
  });

  it("clears a worktree label through the API", async () => {
    const calls = stubProjectApi(() => Response.json({ ok: true, label: null }));
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "label", args: ["feature/search", "--clear"], projectDir: "/repo", port: 5111 },
      {
        resolveServedProject: async () => "myproject",
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([{ call: "PUT /worktrees/wt_search/label", body: { label: null } }]);
    expect(stdout).toEqual(["Cleared label for feature/search"]);
  });

  it("prints subcommand help without calling the API", async () => {
    const calls = stubProjectApi();
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "remove",
        args: ["--help"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        stdout: (message) => stdout.push(message),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([]);
    expect(stdout).toHaveLength(1);
    expect(stdout[0]).toStartWith("Usage:\n  webmux remove <worktree> [--force] [--keep-branch]\n");
    expect(stdout[0]).toContain("--keep-branch");
    expect(stdout[0]).toContain("JSON output (--json):\n  { removed: <id>, branchDeleted: boolean }");
  });

  describe("--json", () => {
    const runJson = async (command: Parameters<typeof runWorktreeCommand>[0]["command"], args: string[]) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const switchCalls: TmuxTarget[] = [];
      const exitCode = await runWorktreeCommand(
        { command, args, projectDir: "/repo", port: 5111, json: true },
        {
          resolveServedProject: async () => "myproject",
          stdout: (message) => stdout.push(message),
          stderr: (message) => stderr.push(message),
          switchToTmuxWindow: (target) => switchCalls.push(target),
          creationPollIntervalMs: 1,
        },
      );
      return { exitCode, stdout, stderr, switchCalls, json: stdout.length === 1 ? JSON.parse(stdout[0]) : undefined };
    };

    it("show prints the snapshot with its ports and artifacts", async () => {
      const ports = [{ label: "web", port: 4100, keep: false, running: true }];
      const artifacts = [
        {
          id: "a1",
          path: "/p.md",
          title: "P",
          kind: "markdown",
          createdAt: "",
          updatedAt: "",
          exists: true,
          mtimeMs: 1,
          size: 1,
        },
      ];
      const calls = stubProjectApi((call) =>
        call.endsWith("/ports") ? Response.json({ ports }) : Response.json({ artifacts }),
      );

      const { exitCode, json } = await runJson("show", ["feature/search"]);

      expect(exitCode).toBe(0);
      expect(calls.map(({ call }) => call).sort()).toEqual([
        "GET /worktrees/wt_search/artifacts",
        "GET /worktrees/wt_search/ports",
      ]);
      expect(json).toMatchObject({ id: "wt_search", branch: "feature/search", ports, artifacts });
    });

    it("show prints key/value lines without --json", async () => {
      stubProjectApi(
        (call) => (call.endsWith("/ports") ? Response.json({ ports: [] }) : Response.json({ artifacts: [] })),
        [snapshot("feature/search", { services: [], prs: [] })],
      );
      const stdout: string[] = [];

      const exitCode = await runWorktreeCommand(
        { command: "show", args: ["feature/search"], projectDir: "/repo", port: 5111 },
        { resolveServedProject: async () => "myproject", stdout: (message) => stdout.push(message) },
      );

      expect(exitCode).toBe(0);
      expect(stdout.slice(0, 2)).toEqual(["id\twt_feature/search", "branch\tfeature/search"]);
    });

    it("show reports an unknown branch as a JSON error on stdout", async () => {
      stubProjectApi();

      const { exitCode, stdout, stderr } = await runJson("show", ["nope"]);

      expect(exitCode).toBe(3);
      expect(JSON.parse(stdout[0])).toEqual({ error: { code: "not_found", message: "Worktree not found: nope" } });
      expect(stderr).toEqual([]);
    });

    it("reports a usage error as a JSON error on stdout", async () => {
      const { exitCode, json, stderr } = await runJson("open", []);

      expect(exitCode).toBe(2);
      expect(json).toEqual({ error: { code: "usage", message: "Missing required argument: <worktree>" } });
      expect(stderr).toEqual([]);
    });

    it("open and close print the snapshot fetched after the action", async () => {
      stubProjectApi(() => Response.json({ ok: true, tmux: SEARCH_TMUX_TARGET }));
      const opened = await runJson("open", ["feature/search"]);
      expect(opened.json).toMatchObject({ id: "wt_search", branch: "feature/search" });
      expect(opened.switchCalls).toEqual([SEARCH_TMUX_TARGET]);

      stubProjectApi();
      expect((await runJson("close", ["feature/search"])).json).toMatchObject({ id: "wt_search" });
    });

    it("remove, label and send print what they changed", async () => {
      stubProjectApi(() => Response.json({ ok: true, branchDeleted: true }));
      expect((await runJson("remove", ["feature/search"])).json).toEqual({ removed: "wt_search", branchDeleted: true });

      stubProjectApi(() => Response.json({ ok: true, label: "Search" }));
      expect((await runJson("label", ["feature/search", "--text", "Search"])).json).toEqual({ label: "Search" });

      stubProjectApi(() => Response.json({ ok: true, delivery: "queued" }));
      expect((await runJson("send", ["feature/search", "--prompt", "hi"])).json).toEqual({
        sent: true,
        worktree: "wt_search",
        delivery: "queued",
      });
    });

    it("add prints the created snapshots and sends progress to stderr", async () => {
      let worktreeId: string | null = null;
      stubFetch(async (input, init) => {
        const call = `${init?.method ?? "GET"} ${String(input).slice(PROJECT_API_BASE.length)}`;
        if (call === "GET /project") {
          return Response.json({
            project: { name: "repo", mainBranch: "main" },
            worktrees: [],
            pendingCreations: [],
            notifications: [],
          });
        }
        if (call === "GET /worktrees") {
          return Response.json({
            worktrees: [
              { id: worktreeId, branch: "feature/search", tabs: [], activeTabId: null },
              { id: "other", branch: "x", tabs: [], activeTabId: null },
            ],
          });
        }
        worktreeId = JSON.parse(String(init?.body)).worktreeId;
        return Response.json(
          { worktrees: [{ worktreeId, branch: "feature/search", tabs: [], tmux: SEARCH_TMUX_TARGET }] },
          { status: 201 },
        );
      });

      const { exitCode, json, stderr } = await runJson("add", ["feature/search", "--from-linear", "ENG-1"]);

      expect(exitCode).toBe(0);
      expect(json.worktrees.map((worktree: { branch: string }) => worktree.branch)).toEqual(["feature/search"]);
      expect(stderr).toEqual(["Resolving Linear issue ENG-1..."]);
    });

    it("prune prints removed, skipped and failed without prompting under --yes", async () => {
      stubProjectApi((_call, body) =>
        Response.json(
          (body as { dryRun?: boolean }).dryRun
            ? { branches: ["a", "b"], skipped: [{ branch: "c", reason: "busy" }], failed: [] }
            : { branches: ["a"], skipped: [], failed: [{ branch: "b", error: "dirty" }] },
        ),
      );
      const prompts: number[] = [];
      const stdout: string[] = [];

      const exitCode = await runWorktreeCommand(
        { command: "prune", args: ["--yes"], projectDir: "/repo", port: 5111, json: true },
        {
          resolveServedProject: async () => "myproject",
          stdout: (message) => stdout.push(message),
          confirmPrune: async (count) => {
            prompts.push(count);
            return true;
          },
        },
      );

      expect(exitCode).toBe(1);
      expect(prompts).toEqual([]);
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(stdout[0])).toEqual({
        removed: ["a"],
        skipped: [{ branch: "c", reason: "busy" }],
        failed: [{ branch: "b", error: "dirty" }],
      });
    });

    it("prune prints the dry-run skips when nothing is closed", async () => {
      stubProjectApi(() => Response.json({ branches: [], skipped: [{ branch: "c", reason: "busy" }], failed: [] }));

      const { exitCode, json } = await runJson("prune", ["--yes"]);

      expect(exitCode).toBe(0);
      expect(json).toEqual({ removed: [], skipped: [{ branch: "c", reason: "busy" }], failed: [] });
    });

    it("prune without --yes is a usage error under --json and never prompts", async () => {
      const calls = stubProjectApi();

      const { exitCode, json } = await runJson("prune", []);

      expect(exitCode).toBe(2);
      expect(json).toEqual({ error: { code: "usage", message: expect.stringContaining("pass --yes") } });
      expect(calls).toEqual([]);
    });

    it("prune --dry-run prints what would be removed and deletes nothing", async () => {
      const calls = stubProjectApi(() =>
        Response.json({ branches: ["a"], skipped: [{ branch: "b", reason: "dirty" }], failed: [] }),
      );

      const { exitCode, json } = await runJson("prune", ["--dry-run"]);

      expect(exitCode).toBe(0);
      expect(json).toEqual({ removed: ["a"], skipped: [{ branch: "b", reason: "dirty" }], failed: [] });
      expect(calls).toEqual([{ call: "POST /worktrees/prune", body: { dryRun: true } }]);
    });
  });

  describe("prune", () => {
    const pruneResponse = (overrides: Record<string, unknown> = {}) => ({
      branches: [],
      skipped: [],
      failed: [],
      ...overrides,
    });

    const runPrune = async (
      respond: (body: { dryRun?: boolean; branches?: string[] }) => Record<string, unknown>,
      confirm: (count: number) => boolean = () => true,
      { args = [] as string[], interactive = true } = {},
    ) => {
      const calls = stubProjectApi((_call, body) =>
        Response.json(respond(body as { dryRun?: boolean; branches?: string[] })),
      );
      const out = { stdout: [] as string[], stderr: [] as string[], confirmCalls: [] as number[] };
      const exitCode = await runWorktreeCommand(
        { command: "prune", args, projectDir: "/repo", port: 5111 },
        {
          resolveServedProject: async () => "myproject",
          isInteractive: () => interactive,
          confirmPrune: async (count) => {
            out.confirmCalls.push(count);
            return confirm(count);
          },
          stdout: (message) => out.stdout.push(message),
          stderr: (message) => out.stderr.push(message),
        },
      );
      return { exitCode, calls, ...out };
    };

    it("previews with a dry run, then prunes exactly the confirmed branches", async () => {
      const { exitCode, calls, confirmCalls, stdout } = await runPrune((body) =>
        pruneResponse({ branches: body.dryRun ? ["feature/search", "feature/api"] : body.branches }),
      );

      expect(exitCode).toBe(0);
      expect(confirmCalls).toEqual([2]);
      expect(calls).toEqual([
        { call: "POST /worktrees/prune", body: { dryRun: true } },
        { call: "POST /worktrees/prune", body: { branches: ["feature/search", "feature/api"] } },
      ]);
      expect(stdout).toEqual(["Pruned 2 worktrees: feature/search, feature/api"]);
    });

    it("prints dry-run skipped items before asking for confirmation", async () => {
      const order: string[] = [];
      const calls = stubProjectApi((_call, body) =>
        Response.json(
          (body as { dryRun?: boolean }).dryRun
            ? { branches: ["a"], skipped: [{ branch: "dirty-one", reason: "uncommitted changes" }], failed: [] }
            : { branches: ["a"], skipped: [], failed: [] },
        ),
      );
      const stdout: string[] = [];
      const exitCode = await runWorktreeCommand(
        { command: "prune", args: [], projectDir: "/repo", port: 5111 },
        {
          resolveServedProject: async () => "myproject",
          isInteractive: () => true,
          confirmPrune: async () => {
            order.push(`confirm after ${stdout.length} lines`);
            return true;
          },
          stdout: (message) => stdout.push(message),
        },
      );

      expect(exitCode).toBe(0);
      expect(calls).toHaveLength(2);
      expect(order).toEqual(["confirm after 1 lines"]);
      expect(stdout).toEqual(["Skipped dirty-one: uncommitted changes", "Pruned 1 worktree: a"]);
    });

    it("exits 0 with only Skipped lines when every confirmed branch is skipped", async () => {
      const { exitCode, stdout, stderr } = await runPrune((body) =>
        body.dryRun
          ? pruneResponse({ branches: ["a"] })
          : pruneResponse({ skipped: [{ branch: "a", reason: "became active" }] }),
      );

      expect(exitCode).toBe(0);
      expect(stderr).toEqual([]);
      expect(stdout).toEqual(["Skipped a: became active"]);
    });

    it("does not ask or prune when no worktree is closed", async () => {
      const { exitCode, calls, confirmCalls, stdout } = await runPrune(() => pruneResponse());

      expect(exitCode).toBe(0);
      expect(confirmCalls).toEqual([]);
      expect(calls).toEqual([{ call: "POST /worktrees/prune", body: { dryRun: true } }]);
      expect(stdout).toEqual(["No closed worktrees to prune."]);
    });

    it("aborts without pruning when confirmation is declined", async () => {
      const { exitCode, calls, stdout } = await runPrune(
        () => pruneResponse({ branches: ["feature/search"] }),
        () => false,
      );

      expect(exitCode).toBe(0);
      expect(calls).toEqual([{ call: "POST /worktrees/prune", body: { dryRun: true } }]);
      expect(stdout).toEqual(["Aborted."]);
    });

    it("reports skipped and failed worktrees and exits 1 when any failed", async () => {
      const { exitCode, stdout, stderr } = await runPrune((body) =>
        body.dryRun
          ? pruneResponse({ branches: ["a", "b", "c"] })
          : pruneResponse({
              branches: ["a"],
              skipped: [{ branch: "b", reason: "busy" }],
              failed: [{ branch: "c", error: "dirty" }],
            }),
      );

      expect(exitCode).toBe(1);
      expect(stdout).toEqual(["Skipped b: busy", "Pruned 1 worktree: a"]);
      expect(stderr).toEqual(["Failed to prune c: dirty"]);
    });

    it("prunes without asking under --yes, even without a TTY", async () => {
      const { exitCode, calls, confirmCalls, stdout } = await runPrune(
        (body) => pruneResponse({ branches: body.dryRun ? ["a"] : body.branches }),
        () => true,
        { args: ["--yes"], interactive: false },
      );

      expect(exitCode).toBe(0);
      expect(confirmCalls).toEqual([]);
      expect(calls).toHaveLength(2);
      expect(stdout).toEqual(["Pruned 1 worktree: a"]);
    });

    it("fails with a usage error telling to pass --yes when there is no TTY", async () => {
      const { exitCode, calls, confirmCalls, stderr } = await runPrune(
        () => pruneResponse({ branches: ["a"] }),
        () => true,
        { interactive: false },
      );

      expect(exitCode).toBe(2);
      expect(calls).toEqual([]);
      expect(confirmCalls).toEqual([]);
      expect(stderr[0]).toContain("pass --yes");
    });

    it("lists what would be removed with --dry-run, without asking or pruning, even without a TTY", async () => {
      const { exitCode, calls, confirmCalls, stdout } = await runPrune(
        () => pruneResponse({ branches: ["a", "b"], skipped: [{ branch: "c", reason: "unpushed" }] }),
        () => true,
        { args: ["--dry-run"], interactive: false },
      );

      expect(exitCode).toBe(0);
      expect(confirmCalls).toEqual([]);
      expect(calls).toEqual([{ call: "POST /worktrees/prune", body: { dryRun: true } }]);
      expect(stdout).toEqual(["Skipped c: unpushed", "Would remove a", "Would remove b"]);
    });

    it("exits 1 when every prune failed", async () => {
      const { exitCode, stdout, stderr } = await runPrune((body) =>
        body.dryRun ? pruneResponse({ branches: ["a"] }) : pruneResponse({ failed: [{ branch: "a", error: "dirty" }] }),
      );

      expect(exitCode).toBe(1);
      expect(stdout).toEqual([]);
      expect(stderr).toEqual(["Failed to prune a: dirty"]);
    });
  });

  it("returns a failing exit code when the API call fails", async () => {
    stubProjectApi(() => Response.json({ error: "Worktree has uncommitted changes: feature/search" }, { status: 409 }));
    const stdout: string[] = [];
    const stderr: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "remove", args: ["feature/search"], projectDir: "/repo", port: 5111 },
      {
        resolveServedProject: async () => "myproject",
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
      },
    );

    expect(exitCode).toBe(4);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(["error: Worktree has uncommitted changes: feature/search"]);
  });

  it("reports an unknown branch without calling the API", async () => {
    const calls = stubProjectApi();
    const stderr: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "close", args: ["feature/missing"], projectDir: "/repo", port: 5111 },
      {
        resolveServedProject: async () => "myproject",
        stdout: () => {},
        stderr: (message) => stderr.push(message),
      },
    );

    expect(exitCode).toBe(3);
    expect(calls).toEqual([]);
    expect(stderr).toEqual(["error: Worktree not found: feature/missing"]);
  });

  it("rejects invalid branch arguments before calling the API", async () => {
    const calls = stubProjectApi();
    const stderr: string[] = [];

    const exitCode = await runWorktreeCommand(
      {
        command: "open",
        args: ["feature..search"],
        projectDir: "/repo",
        port: 5111,
      },
      {
        stderr: (message) => stderr.push(message),
      },
    );

    expect(exitCode).toBe(2);
    expect(calls).toEqual([]);
    expect(stderr).toEqual(["error: Invalid worktree name", "usage: webmux open <worktree> [--focus | --no-focus]"]);
  });

  describe("list", () => {
    const HEADER = "branch\tid\tlabel\tstatus\tmux\tarchived\tprofile\tagentName";
    const runList = async (args: string[], worktrees: Array<Record<string, unknown>>, json = false) => {
      stubProjectApi(undefined, worktrees);
      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCode = await runWorktreeCommand(
        { command: "list", args, projectDir: "/repo", port: 5111, json },
        {
          resolveServedProject: async () => "myproject",
          stdout: (message) => stdout.push(message),
          stderr: (message) => stderr.push(message),
        },
      );
      return { exitCode, stdout, stderr };
    };

    it("lists the served snapshots in server order as tab-separated columns under a header", async () => {
      const { exitCode, stdout, stderr } = await runList(
        [],
        [
          snapshot("fix-bug", { status: "closed" }),
          snapshot("my-feature", { mux: true, agentName: "claude", status: "running", label: "Search" }),
        ],
      );

      expect(exitCode).toBe(0);
      expect(stdout).toEqual([
        HEADER,
        "fix-bug\twt_fix-bug\t-\tclosed\tfalse\tfalse\tdefault\tcodex",
        "my-feature\twt_my-feature\tSearch\trunning\ttrue\tfalse\tdefault\tclaude",
      ]);
      expect(stderr).toEqual([]);
    });

    it("lists and searches workspace labels, base branches, profiles and agents", async () => {
      const worktrees = [
        snapshot("random-name", { label: "Search ranking", baseBranch: "develop", profile: "fast" }),
        snapshot("other"),
      ];

      for (const search of ["ranking", "develop", "fast"]) {
        const { stdout } = await runList(["--search", search], worktrees);
        expect(stdout).toHaveLength(2);
        expect(stdout[1]).toStartWith("random-name\twt_random-name\tSearch ranking\t");
      }
      const none = await runList(["--search", "claude"], worktrees);
      expect(none.stdout).toEqual([HEADER]);
      expect(none.stderr).toEqual(['No worktrees found for "claude".']);
    });

    it("lists archived worktrees with the rest, without a notice", async () => {
      const { stdout, stderr } = await runList([], [snapshot("live"), snapshot("old", { archived: true })]);

      expect(stdout).toHaveLength(3);
      expect(stdout[1]).toStartWith("live\twt_live\t-\t-\tfalse\tfalse\t");
      expect(stdout[2]).toStartWith("old\twt_old\t-\t-\tfalse\ttrue\t");
      expect(stderr).toEqual([]);
    });

    it("prints only the header, and a notice on stderr, when no worktrees exist", async () => {
      expect(await runList([], [])).toEqual({ exitCode: 0, stdout: [HEADER], stderr: ["No worktrees found."] });
    });

    it("prints the filtered snapshots as one JSON object with --json", async () => {
      const { exitCode, stdout, stderr } = await runList(
        ["--search", "live"],
        [snapshot("live"), snapshot("other"), snapshot("live-old", { archived: true })],
        true,
      );

      expect(exitCode).toBe(0);
      expect(stdout).toHaveLength(1);
      const parsed = JSON.parse(stdout[0]);
      expect(parsed.worktrees.map((worktree: { branch: string }) => worktree.branch)).toEqual(["live", "live-old"]);
      expect(parsed.worktrees[0]).toMatchObject({ id: "wt_live", profile: "default", agentName: "codex" });
      expect(stderr).toEqual([]);
    });
  });

  it("prints list help without calling the API", async () => {
    const calls = stubProjectApi();
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "list", args: ["--help"], projectDir: "/repo", port: 5111 },
      {
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([]);
    expect(stdout).toHaveLength(1);
    expect(stdout[0]).toContain("webmux list [--search <text>] [--all-projects]");
    expect(stdout[0]).toContain("--all-projects");
    expect(stdout[0]).toContain("JSON output (--json):\n  { worktrees: Snapshot[] }");
  });

  describe("list --all-projects", () => {
    const HUB_BASE = "http://localhost:5111/api/projects";
    const HEADER = "project\tbranch\tid\tlabel\tstatus\tmux\tarchived\tprofile\tagentName";

    const registered = [
      { prefix: "alpha", name: "alpha", path: "/alpha", active: false },
      { prefix: "broken", name: "broken", path: "/broken", active: false },
      { prefix: "empty", name: "empty", path: "/empty", active: false },
      { prefix: "gamma", name: "gamma", path: "/gamma", active: false },
    ];
    // A project's value is its worktrees; a string is the HTTP 500 error message the project's API answers with.
    type Listing = Array<Record<string, unknown>> | string;
    const listings = (): Record<string, Listing> => ({
      alpha: [
        snapshot("fix-bug", { mux: true }),
        snapshot("add-search"),
        snapshot("fresh", { status: "creating", creation: { phase: "creating_worktree" } }),
      ],
      broken: "fatal: not a git repository\nhint: run git init",
      empty: [],
      gamma: [snapshot("live"), snapshot("old-idea", { archived: true })],
    });

    async function runListAllProjects(
      args: string[],
      projects: Array<Record<string, unknown>> = registered,
      worktrees: Record<string, Listing> = listings(),
      fetchProjectsResponse: () => Response = () => Response.json({ projects }),
      json = false,
    ): Promise<{ exitCode: number; stdout: string[]; stderr: string[]; requests: string[] }> {
      const requests: string[] = [];
      stubFetch(async (input) => {
        const url = String(input);
        requests.push(url);
        if (url === HUB_BASE) return fetchProjectsResponse();
        const prefix = Object.keys(worktrees).find((name) => url === `${HUB_BASE}/${name}/worktrees`);
        if (prefix === undefined) throw new Error(`Unexpected request: ${url}`);
        const listing = worktrees[prefix];
        if (typeof listing === "string") return Response.json({ error: listing }, { status: 500 });
        return Response.json({ worktrees: listing.map((worktree) => ({ ...worktree, tabs: [], activeTabId: null })) });
      });
      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCode = await runWorktreeCommand(
        { command: "list", args, projectDir: "/not-a-project", port: 5111, json },
        { stdout: (msg) => stdout.push(msg), stderr: (msg) => stderr.push(msg) },
      );
      return { exitCode, stdout, stderr, requests };
    }

    it("prints one table with a project column, reports a failed project on stderr and exits 1", async () => {
      const { exitCode, stdout, stderr, requests } = await runListAllProjects(["--all-projects"]);

      expect(exitCode).toBe(1);
      expect(requests.sort()).toEqual([
        HUB_BASE,
        ...["alpha", "broken", "empty", "gamma"].map((name) => `${HUB_BASE}/${name}/worktrees`),
      ]);
      expect(stdout.map((line) => line.split("\t").slice(0, 2).join(" "))).toEqual([
        "project branch",
        "alpha fix-bug",
        "alpha add-search",
        "alpha fresh",
        "gamma live",
        "gamma old-idea",
      ]);
      expect(stdout[0]).toBe(HEADER);
      expect(stdout[3]).toContain("\tcreating\t");
      expect(stderr).toEqual([
        "error: failed to list worktrees of broken (broken): fatal: not a git repository\nhint: run git init",
      ]);
    });

    it("applies --search to every project", async () => {
      const { stdout } = await runListAllProjects(["--all-projects", "--search", "i"]);

      expect(stdout.map((line) => line.split("\t").slice(0, 2).join(" "))).toEqual([
        "project branch",
        "alpha fix-bug",
        "gamma live",
        "gamma old-idea",
      ]);
    });

    it("prints every project as one JSON object with --json, with an error on the failed one", async () => {
      const { exitCode, stdout, stderr } = await runListAllProjects(
        ["--all-projects"],
        registered,
        listings(),
        undefined,
        true,
      );

      expect(exitCode).toBe(1);
      expect(stdout).toHaveLength(1);
      const { projects } = JSON.parse(stdout[0]);
      expect(
        projects.map((project: { prefix: string; worktrees: { branch: string }[] }) => [
          project.prefix,
          project.worktrees.map((worktree) => worktree.branch),
        ]),
      ).toEqual([
        ["alpha", ["fix-bug", "add-search", "fresh"]],
        ["broken", []],
        ["empty", []],
        ["gamma", ["live", "old-idea"]],
      ]);
      expect(projects[0]).toMatchObject({ name: "alpha", path: "/alpha" });
      expect(projects[0].error).toBeUndefined();
      expect(projects[1].error).toBe("fatal: not a git repository\nhint: run git init");
      expect(stderr).toEqual([]);
    });

    it("exits 0 when every project lists", async () => {
      const { exitCode } = await runListAllProjects(["--all-projects"], registered.slice(0, 1), {
        alpha: [snapshot("fix-bug")],
      });

      expect(exitCode).toBe(0);
    });

    it("uses the standard connection wording when the server is unreachable", async () => {
      const { exitCode, stdout, stderr } = await runListAllProjects(["--all-projects"], registered, listings(), () => {
        throw new TypeError("fetch failed");
      });

      expect(exitCode).toBe(5);
      expect(stdout).toEqual([]);
      expect(stderr).toEqual(["error: Could not connect to webmux server on port 5111. Is it running?"]);
    });

    it("reports an unreachable server as a JSON error on stdout with --json", async () => {
      const { exitCode, stdout, stderr } = await runListAllProjects(
        ["--all-projects"],
        registered,
        listings(),
        () => {
          throw new TypeError("fetch failed");
        },
        true,
      );

      expect(exitCode).toBe(5);
      expect(JSON.parse(stdout[0])).toEqual({
        error: { code: "unreachable", message: "Could not connect to webmux server on port 5111. Is it running?" },
      });
      expect(stderr).toEqual([]);
    });

    it("prints a hint on stderr when no project is registered", async () => {
      const { exitCode, stdout, stderr } = await runListAllProjects(["--all-projects"], [], {});

      expect(exitCode).toBe(0);
      expect(stdout).toEqual([HEADER]);
      expect(stderr).toEqual(["No projects registered. Use `webmux project add` to add one."]);
    });
  });

  it("prints prune help without calling the API", async () => {
    const calls = stubProjectApi();
    const stdout: string[] = [];

    const exitCode = await runWorktreeCommand(
      { command: "prune", args: ["--help"], projectDir: "/repo", port: 5111 },
      {
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(exitCode).toBe(0);
    expect(calls).toEqual([]);
    expect(stdout).toHaveLength(1);
    expect(stdout[0]).toStartWith("Usage:\n  webmux prune [--dry-run] [--yes]\n");
  });

  describe("send", () => {
    it("sends the correct HTTP request to the server, addressing the worktree by id", async () => {
      const calls = stubProjectApi();

      const stdout: string[] = [];
      const exitCode = await runWorktreeCommand(
        {
          command: "send",
          args: ["feature/search", "--prompt", "Fix the bug", "--preamble", "Be concise"],
          projectDir: "/repo",
          port: 5111,
        },
        {
          resolveServedProject: async () => "myproject",
          stdout: (msg) => stdout.push(msg),
        },
      );

      expect(exitCode).toBe(0);
      expect(stdout).toEqual(["Sent prompt to feature/search"]);
      expect(calls).toEqual([
        {
          call: "POST /worktrees/wt_search/send",
          body: { text: "Fix the bug", preamble: "Be concise" },
        },
      ]);
    });

    it("passes --steer / --queue and says how the prompt was delivered", async () => {
      const calls = stubProjectApi((_call, body) =>
        Response.json({
          ok: true,
          delivery:
            typeof body === "object" && body !== null && "mode" in body && body.mode === "queue" ? "queued" : "steered",
        }),
      );
      const stdout: string[] = [];
      const run = (flag: string): Promise<number> =>
        runWorktreeCommand(
          { command: "send", args: ["feature/search", "--prompt", "Fix it", flag], projectDir: "/repo", port: 5111 },
          { resolveServedProject: async () => "myproject", stdout: (msg) => stdout.push(msg) },
        );

      expect(await run("--steer")).toBe(0);
      expect(await run("--queue")).toBe(0);
      expect(calls.map(({ body }) => body)).toEqual([
        { text: "Fix it", mode: "steer" },
        { text: "Fix it", mode: "queue" },
      ]);
      expect(stdout).toEqual([
        "Steered prompt into the running turn of feature/search",
        "Queued prompt for feature/search: it is sent when the running turn ends",
      ]);
    });

    it("reads the prompt and the preamble from stdin, one of them at a time", async () => {
      const calls = stubProjectApi();
      const run = (args: string[]): Promise<number> =>
        runWorktreeCommand(
          { command: "send", args: ["feature/search", ...args], projectDir: "/repo", port: 5111 },
          {
            resolveServedProject: async () => "myproject",
            stdout: () => {},
            stderr: () => {},
            readStdin: async () => "line 1\nline 2\n",
          },
        );

      expect(await run(["--prompt", "-", "--preamble", "Be concise"])).toBe(0);
      expect(await run(["--prompt", "Fix it", "--preamble", "-"])).toBe(0);
      expect(calls.map(({ body }) => body)).toEqual([
        { text: "line 1\nline 2", preamble: "Be concise" },
        { text: "Fix it", preamble: "line 1\nline 2" },
      ]);

      expect(await run(["--prompt", "-", "--preamble", "-"])).toBe(2);
      expect(calls).toHaveLength(2);
    });

    it("reports server errors with the error message", async () => {
      stubProjectApi(() => Response.json({ error: "Worktree is being created: wt_search" }, { status: 409 }));

      const stderr: string[] = [];
      const exitCode = await runWorktreeCommand(
        {
          command: "send",
          args: ["feature/search", "--prompt", "Fix it"],
          projectDir: "/repo",
          port: 5111,
        },
        {
          resolveServedProject: async () => "myproject",
          stderr: (msg) => stderr.push(msg),
        },
      );

      expect(exitCode).toBe(4);
      expect(stderr).toEqual(["error: Worktree is being created: wt_search"]);
    });

    it("reports an unknown branch without calling the server", async () => {
      const calls = stubProjectApi();

      const stderr: string[] = [];
      const exitCode = await runWorktreeCommand(
        { command: "send", args: ["no-such", "--prompt", "Fix it"], projectDir: "/repo", port: 5111 },
        {
          resolveServedProject: async () => "myproject",
          stderr: (msg) => stderr.push(msg),
        },
      );

      expect(exitCode).toBe(3);
      expect(calls).toEqual([]);
      expect(stderr).toEqual(["error: Worktree not found: no-such"]);
    });

    it("shows a friendly message when the server is unreachable", async () => {
      stubFetch(async () => {
        throw new TypeError("fetch failed");
      });

      const stderr: string[] = [];
      const exitCode = await runWorktreeCommand(
        {
          command: "send",
          args: ["feature/search", "--prompt", "Fix it"],
          projectDir: "/repo",
          port: 9999,
        },
        {
          resolveServedProject: async () => "myproject",
          stderr: (msg) => stderr.push(msg),
        },
      );

      expect(exitCode).toBe(5);
      expect(stderr).toEqual(["error: Could not connect to webmux server on port 9999. Is it running?"]);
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
          stdout: (msg) => stdout.push(msg),
        },
      );

      expect(exitCode).toBe(0);
      expect(fetchCalled).toBe(false);
      expect(stdout[0]).toContain("webmux send");
    });
  });
});

describe("parsePortCommandArgs", () => {
  const x = { kind: "branch", name: "feature/x" } as const;

  it("gets a label for the current worktree, optionally with a fixed port", () => {
    expect(parsePortCommandArgs(["get", "web"], x)).toEqual({ action: "get", target: x, label: "web" });
    expect(parsePortCommandArgs(["get", "web", "--port", "5173"], x)).toEqual({
      action: "get",
      target: x,
      label: "web",
      port: 5173,
    });
  });

  it("parses --keep, alone or with --port", () => {
    expect(parsePortCommandArgs(["get", "web", "--keep"], x)).toEqual({
      action: "get",
      target: x,
      label: "web",
      keep: true,
    });
    expect(parsePortCommandArgs(["get", "--keep", "web", "--port", "5173"], x)).toEqual({
      action: "get",
      target: x,
      label: "web",
      port: 5173,
      keep: true,
    });
  });

  it("parses ls and rm, and lets --worktree override the default", () => {
    expect(parsePortCommandArgs(["ls"], x)).toEqual({ action: "list", target: x });
    expect(parsePortCommandArgs(["rm", "web", "--worktree", "other"], x)).toEqual({
      action: "remove",
      target: { kind: "branch", name: "other" },
      label: "web",
    });
  });

  it("accepts -w as a short --worktree", () => {
    expect(parsePortCommandArgs(["ls", "-w", "other"], null)).toEqual({
      action: "list",
      target: { kind: "branch", name: "other" },
    });
  });

  it("defaults to an id target, and lets --worktree override it with a branch", () => {
    const id = { kind: "id", id: "wt_1" } as const;
    expect(parsePortCommandArgs(["get", "web"], id)).toEqual({ action: "get", target: id, label: "web" });
    expect(parsePortCommandArgs(["ls", "--worktree", "feature/x"], id)).toEqual({ action: "list", target: x });
  });

  it("requires an explicit subcommand, with no default action or alias", () => {
    expect(() => parsePortCommandArgs([], x)).toThrow("Missing subcommand: get|ls|rm");
    expect(() => parsePortCommandArgs(["web"], x)).toThrow("Unknown port subcommand: web");
    expect(() => parsePortCommandArgs(["list"], x)).toThrow("Unknown port subcommand: list");
  });

  it("rejects bad input", () => {
    expect(() => parsePortCommandArgs(["get", "web"], null)).toThrow("--worktree");
    expect(() => parsePortCommandArgs(["get"], x)).toThrow("Missing required argument: <label>");
    expect(() => parsePortCommandArgs(["get", "Web"], x)).toThrow("Invalid label");
    expect(() => parsePortCommandArgs(["get", "web", "extra"], x)).toThrow("Unexpected argument: extra");
    expect(() => parsePortCommandArgs(["get", "web", "--port", "99999"], x)).toThrow("Invalid port");
    expect(() => parsePortCommandArgs(["rm"], x)).toThrow("Missing required argument: <label>");
    expect(() => parsePortCommandArgs(["ls", "extra"], x)).toThrow("Unexpected argument: extra");
  });

  it("accepts --port and --keep only on get", () => {
    expect(() => parsePortCommandArgs(["rm", "web", "--port", "1"], x)).toThrow(
      'The "rm" subcommand does not take --port',
    );
    expect(() => parsePortCommandArgs(["rm", "web", "--keep"], x)).toThrow('The "rm" subcommand does not take --keep');
    expect(() => parsePortCommandArgs(["ls", "--keep"], x)).toThrow('The "ls" subcommand does not take --keep');
  });

  it("returns null for --help", () => {
    expect(parsePortCommandArgs(["--help"], null)).toBeNull();
  });
});

describe("runWorktreeCommand port", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("prints only the allocated port so it can be captured with $(...)", async () => {
    const calls = stubProjectApi(() => Response.json({ label: "web", port: 4100, keep: false }));

    const stdout: string[] = [];
    const exitCode = await runWorktreeCommand(
      { command: "port", args: ["get", "web"], projectDir: "/repo", port: 5111 },
      {
        resolveServedProject: async () => "myproject",
        resolveDefaultWorktreeTarget: () => ({ kind: "branch", name: "feature/search" }),
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["4100"]);
    expect(calls).toEqual([{ call: "POST /worktrees/wt_search/ports", body: { label: "web" } }]);
  });

  it("sends keep when registering with --keep", async () => {
    const calls = stubProjectApi(() => Response.json({ label: "web", port: 4100, keep: true }));

    const stdout: string[] = [];
    const exitCode = await runWorktreeCommand(
      { command: "port", args: ["get", "web", "--keep"], projectDir: "/repo", port: 5111 },
      {
        resolveServedProject: async () => "myproject",
        resolveDefaultWorktreeTarget: () => ({ kind: "branch", name: "feature/search" }),
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["4100"]);
    expect(calls.map(({ body }) => body)).toEqual([{ label: "web", keep: true }]);
  });

  it("lists registrations with their status", async () => {
    stubProjectApi(() =>
      Response.json({
        ports: [
          { label: "web", port: 4100, keep: false, running: true },
          { label: "api", port: 4101, keep: false, running: false },
          { label: "oauth", port: 4102, keep: true, running: false },
        ],
      }),
    );

    const stdout: string[] = [];
    const exitCode = await runWorktreeCommand(
      { command: "port", args: ["ls"], projectDir: "/repo", port: 5111 },
      {
        resolveServedProject: async () => "myproject",
        resolveDefaultWorktreeTarget: () => ({ kind: "branch", name: "feature/search" }),
        stdout: (msg) => stdout.push(msg),
      },
    );

    expect(exitCode).toBe(0);
    expect(stdout).toEqual([
      "label\tport\tkeep\trunning",
      "web\t4100\tfalse\ttrue",
      "api\t4101\tfalse\tfalse",
      "oauth\t4102\ttrue\tfalse",
    ]);
  });

  describe("--json", () => {
    const runPort = async (args: string[], respond: (call: string) => Response) => {
      const calls = stubProjectApi((call) => respond(call));
      const stdout: string[] = [];
      const exitCode = await runWorktreeCommand(
        { command: "port", args, projectDir: "/repo", port: 5111, json: true },
        {
          resolveServedProject: async () => "myproject",
          resolveDefaultWorktreeTarget: () => ({ kind: "branch", name: "feature/search" }),
          stdout: (msg) => stdout.push(msg),
        },
      );
      return { exitCode, calls, stdout };
    };

    it("prints the registered port with its running state", async () => {
      const { exitCode, calls, stdout } = await runPort(["get", "web"], (call) =>
        call.startsWith("POST ")
          ? Response.json({ label: "web", port: 4100, keep: false })
          : Response.json({ ports: [{ label: "web", port: 4100, keep: false, running: true }] }),
      );

      expect(exitCode).toBe(0);
      expect(calls.map(({ call }) => call)).toEqual([
        "POST /worktrees/wt_search/ports",
        "GET /worktrees/wt_search/ports",
      ]);
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(stdout[0])).toEqual({ label: "web", port: 4100, keep: false, running: true });
    });

    it("prints the list and the released label", async () => {
      const ports = [{ label: "web", port: 4100, keep: false, running: true }];
      expect(JSON.parse((await runPort(["ls"], () => Response.json({ ports }))).stdout[0])).toEqual({ ports });
      expect(JSON.parse((await runPort(["rm", "web"], () => Response.json({ ok: true }))).stdout[0])).toEqual({
        released: "web",
      });
    });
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

    async function runPort(
      args: string[],
      projectDir: string,
    ): Promise<{ exitCode: number; calls: string[]; stdout: string[] }> {
      const apiCalls = stubProjectApi(
        (call) => {
          if (call.startsWith("GET ")) return Response.json({ ports: [] });
          if (call.startsWith("DELETE ")) return Response.json({ ok: true });
          return Response.json({ label: "web", port: 4100, keep: false });
        },
        [
          { id: "wt_feature_other", branch: "feature/other" },
          { id: "wt_feature_local", branch: "feature/local" },
        ],
      );
      const stdout: string[] = [];
      const exitCode = await runWorktreeCommand(
        { command: "port", args, projectDir, port: 5111 },
        {
          resolveServedProject: async () => "myproject",
          stdout: (msg) => stdout.push(msg),
        },
      );
      return { exitCode, calls: apiCalls.map(({ call }) => call), stdout };
    }

    it("addresses the agent's worktree by $WEBMUX_WORKTREE_ID, ignoring a stale $WEBMUX_BRANCH", async () => {
      process.env.WEBMUX_WORKTREE_ID = "wt_search";
      process.env.WEBMUX_BRANCH = "feature/renamed-away";
      const base = "/worktrees/wt_search/ports";

      const registered = await runPort(["get", "web"], "/repo");
      expect(registered.exitCode).toBe(0);
      expect(registered.calls).toEqual([`POST ${base}`]);
      expect(registered.stdout).toEqual(["4100"]);
      expect((await runPort(["ls"], "/repo")).calls).toEqual([`GET ${base}`]);
      const removed = await runPort(["rm", "web"], "/repo");
      expect(removed.calls).toEqual([`DELETE ${base}/web`]);
      expect(removed.stdout).toEqual(["Released web"]);
    });

    it("resolves an explicit --worktree branch to its id, even inside an agent pane", async () => {
      process.env.WEBMUX_WORKTREE_ID = "wt_search";
      const { calls } = await runPort(["get", "web", "--worktree", "feature/other"], "/repo");
      expect(calls).toEqual(["POST /worktrees/wt_feature_other/ports"]);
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
      expect(calls).toEqual(["GET /worktrees/wt_feature_local/ports"]);
    });
  });
});

describe("parseArtifactCommandArgs", () => {
  const x = { kind: "branch", name: "feature/x" } as const;
  const cwd = "/work/dir";

  it("adds a path resolved against cwd, optionally with a title", () => {
    expect(parseArtifactCommandArgs(["add", "plan.md"], x, cwd)).toEqual({
      action: "add",
      target: x,
      path: "/work/dir/plan.md",
    });
    expect(parseArtifactCommandArgs(["add", "/abs/plan.md", "--title", "Plan sandbox"], x, cwd)).toEqual({
      action: "add",
      target: x,
      path: "/abs/plan.md",
      title: "Plan sandbox",
    });
    expect(parseArtifactCommandArgs(["add", "--title=T", "docs/a.html"], x, cwd)).toEqual({
      action: "add",
      target: x,
      path: "/work/dir/docs/a.html",
      title: "T",
    });
  });

  it("parses ls and rm, and adds a file named ls like any other", () => {
    expect(parseArtifactCommandArgs(["ls"], x, cwd)).toEqual({ action: "list", target: x });
    expect(parseArtifactCommandArgs(["rm", "art_1"], x, cwd)).toEqual({ action: "remove", target: x, arg: "art_1" });
    expect(parseArtifactCommandArgs(["add", "ls"], x, cwd)).toEqual({ action: "add", target: x, path: "/work/dir/ls" });
  });

  it("targets --worktree over the default, and requires one of them", () => {
    expect(parseArtifactCommandArgs(["ls", "--worktree", "feature/y"], x, cwd)).toEqual({
      action: "list",
      target: { kind: "branch", name: "feature/y" },
    });
    const id = { kind: "id", id: "wt_1" } as const;
    expect(parseArtifactCommandArgs(["ls"], id, cwd)).toEqual({ action: "list", target: id });
    expect(() => parseArtifactCommandArgs(["add", "plan.md"], null, cwd)).toThrow("--worktree");
  });

  it("requires an explicit subcommand, with no default action", () => {
    expect(() => parseArtifactCommandArgs([], x, cwd)).toThrow("Missing subcommand: add|ls|rm");
    expect(() => parseArtifactCommandArgs(["plan.md"], x, cwd)).toThrow("Unknown artifact subcommand: plan.md");
  });

  it("rejects bad input", () => {
    expect(() => parseArtifactCommandArgs(["add"], x, cwd)).toThrow("Missing required argument: <path>");
    expect(() => parseArtifactCommandArgs(["rm"], x, cwd)).toThrow("<id|path>");
    expect(() => parseArtifactCommandArgs(["rm", "a", "b"], x, cwd)).toThrow("Unexpected argument");
    expect(() => parseArtifactCommandArgs(["ls", "extra"], x, cwd)).toThrow("Unexpected argument: extra");
    expect(() => parseArtifactCommandArgs(["add", "a.md", "b.md"], x, cwd)).toThrow("Unexpected argument");
    expect(() => parseArtifactCommandArgs(["add", "a.md", "--bogus"], x, cwd)).toThrow("Unknown option");
    expect(() => parseArtifactCommandArgs(["add", "--title"], x, cwd)).toThrow();
  });

  it("accepts --title only on add", () => {
    expect(() => parseArtifactCommandArgs(["rm", "a", "--title", "T"], x, cwd)).toThrow(
      'The "rm" subcommand does not take --title',
    );
    expect(() => parseArtifactCommandArgs(["ls", "--title", "T"], x, cwd)).toThrow(
      'The "ls" subcommand does not take --title',
    );
  });

  it("returns null for --help and -h", () => {
    expect(parseArtifactCommandArgs(["--help"], null, cwd)).toBeNull();
    expect(parseArtifactCommandArgs(["-h"], null, cwd)).toBeNull();
  });

  it("accepts --worktree=<branch>", () => {
    expect(parseArtifactCommandArgs(["ls", "--worktree=feature/y"], null, cwd)).toEqual({
      action: "list",
      target: { kind: "branch", name: "feature/y" },
    });
  });
});

describe("findArtifactByIdOrPath", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "webmux-artifact-find-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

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
    expect(() => findArtifactByIdOrPath(artifacts, "plan.md", real)).toThrow(
      'Ambiguous: "plan.md" is artifact plan.md and the path of artifact art_1; pass the id or ./plan.md',
    );
    expect(findArtifactByIdOrPath([{ id: "plan.md", path: join(real, "plan.md") }], "plan.md", real)?.id).toBe(
      "plan.md",
    );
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
    id: "plan",
    path: "/work/plan.md",
    title: "Plan",
    kind: "markdown",
    url: "http://localhost:5111/?artifact=plan#myproject/feature/search",
    createdAt: "",
    updatedAt: "",
    exists: true,
    mtimeMs: 1,
    size: 1,
    ...over,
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
        resolveServedProject: async () => "myproject",
        resolveDefaultWorktreeTarget: () => ({ kind: "branch", name: "feature/search" }),
        cwd: "/work",
        stdout: (msg) => stdout.push(msg),
        stderr: (msg) => stderr.push(msg),
        ...overrides,
      },
    );
    return { exitCode, stdout, stderr };
  }

  it("prints the artifact id then its viewer link when registering, sending the absolute path and title", async () => {
    const calls = stubProjectApi(() => Response.json(artifact()));

    const { exitCode, stdout } = await runArtifact(["add", "plan.md", "--title", "Plan"]);

    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["plan", "http://localhost:5111/?artifact=plan#myproject/feature/search"]);
    expect(calls).toEqual([
      { call: "POST /worktrees/wt_search/artifacts", body: { path: "/work/plan.md", title: "Plan" } },
    ]);
  });

  it("registers a screenshot and prints its preview link with the existing add command", async () => {
    const url = "http://localhost:5111/?artifact=screenshot#myproject/feature/search";
    const calls = stubProjectApi(() =>
      Response.json(artifact({ id: "screenshot", kind: "image", path: "/work/screenshot.png", url })),
    );

    const { exitCode, stdout } = await runArtifact(["add", "screenshot.png"]);
    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["screenshot", url]);
    expect(calls).toEqual([{ call: "POST /worktrees/wt_search/artifacts", body: { path: "/work/screenshot.png" } }]);
  });

  it("lists artifacts, flagging missing files", async () => {
    stubProjectApi(() =>
      Response.json({
        artifacts: [
          artifact(),
          artifact({
            id: "old",
            kind: "text",
            title: "Old",
            path: "/work/old.txt",
            exists: false,
            url: "http://x/old",
          }),
        ],
      }),
    );

    const { exitCode, stdout } = await runArtifact(["ls"]);

    expect(exitCode).toBe(0);
    expect(stdout).toEqual([
      "id\tkind\ttitle\tpath\texists\turl",
      "plan\tmarkdown\tPlan\t/work/plan.md\ttrue\thttp://localhost:5111/?artifact=plan#myproject/feature/search",
      "old\ttext\tOld\t/work/old.txt\tfalse\thttp://x/old",
    ]);
  });

  it("prints the artifact, the list and the removed id as JSON with --json", async () => {
    const runJson = async (args: string[], respond: (call: string) => Response): Promise<unknown> => {
      stubProjectApi((call) => respond(call));
      const stdout: string[] = [];
      await runWorktreeCommand(
        { command: "artifact", args, projectDir: "/repo", port: 5111, json: true },
        {
          resolveServedProject: async () => "myproject",
          resolveDefaultWorktreeTarget: () => ({ kind: "branch", name: "feature/search" }),
          cwd: "/work",
          stdout: (msg) => stdout.push(msg),
        },
      );
      expect(stdout).toHaveLength(1);
      return JSON.parse(stdout[0]);
    };

    expect(await runJson(["add", "plan.md"], () => Response.json(artifact()))).toEqual(artifact());
    expect(await runJson(["ls"], () => Response.json({ artifacts: [artifact()] }))).toEqual({
      artifacts: [artifact()],
    });
    expect(
      await runJson(["rm", "plan"], (call) =>
        call.startsWith("DELETE ") ? Response.json({ ok: true }) : Response.json({ artifacts: [artifact()] }),
      ),
    ).toEqual({ removed: "plan" });
  });

  it("removes by id or by path and reports unknown artifacts", async () => {
    const calls = stubProjectApi((call) =>
      call.startsWith("DELETE ") ? Response.json({ ok: true }) : Response.json({ artifacts: [artifact()] }),
    );

    const byId = await runArtifact(["rm", "plan"]);
    expect(byId.stdout).toEqual(["Removed plan"]);
    const byPath = await runArtifact(["rm", "plan.md"]);
    expect(byPath.stdout).toEqual(["Removed plan"]);
    expect(calls.map(({ call }) => call)).toEqual([
      "GET /worktrees/wt_search/artifacts",
      "DELETE /worktrees/wt_search/artifacts/plan",
      "GET /worktrees/wt_search/artifacts",
      "DELETE /worktrees/wt_search/artifacts/plan",
    ]);

    const missing = await runArtifact(["rm", "nope.md"]);
    expect(missing.exitCode).toBe(3);
    expect(missing.stderr).toEqual(["error: No artifact matches: nope.md"]);
  });

  it("exits 3 with the server message when registering a missing file", async () => {
    stubProjectApi(() => Response.json({ error: "File not found: /work/plan.md" }, { status: 404 }));
    const { exitCode, stderr } = await runArtifact(["add", "plan.md"]);
    expect(exitCode).toBe(3);
    expect(stderr.join("\n")).toContain("File not found: /work/plan.md");
  });

  it("resolves --worktree to the worktree with that branch", async () => {
    const calls = stubProjectApi(() => Response.json({ artifacts: [] }), [{ id: "wt_y", branch: "feature/y" }]);
    await runArtifact(["ls", "--worktree", "feature/y"]);
    expect(calls.map(({ call }) => call)).toEqual(["GET /worktrees/wt_y/artifacts"]);
  });

  it("uses an id target without looking up worktrees", async () => {
    const urls: string[] = [];
    stubFetch(async (input: string | URL | Request) => {
      urls.push(String(input));
      return Response.json({ artifacts: [] });
    });
    const { exitCode } = await runArtifact(["ls"], {
      resolveDefaultWorktreeTarget: () => ({ kind: "id", id: "wt_direct" }),
    });
    expect(exitCode).toBe(0);
    expect(urls).toEqual([`${PROJECT_API_BASE}/worktrees/wt_direct/artifacts`]);
  });

  it("reads the title from stdin with --title -", async () => {
    const calls = stubProjectApi(() => Response.json(artifact()));

    const { exitCode } = await runArtifact(["add", "plan.md", "--title", "-"], {
      readStdin: async () => "From stdin\n",
    });

    expect(exitCode).toBe(0);
    expect(calls).toEqual([
      { call: "POST /worktrees/wt_search/artifacts", body: { path: "/work/plan.md", title: "From stdin" } },
    ]);
  });

  it("prints usage for --help", async () => {
    const { exitCode, stdout } = await runArtifact(["--help"]);
    expect(exitCode).toBe(0);
    expect(stdout[0]).toContain("webmux artifact add <path>");
  });
});

describe("parsePaneCommandArgs", () => {
  const x = { kind: "branch" as const, name: "feature/x" };

  it("parses each subcommand, joining the words after -- into the command", () => {
    expect(parsePaneCommandArgs(["add", "web", "--", "PORT=$(webmux port get web) bun run dev"], x)).toEqual({
      action: "add",
      target: x,
      label: "web",
      command: "PORT=$(webmux port get web) bun run dev",
    });
    expect(parsePaneCommandArgs(["add", "web", "-w", "other", "--", "bun", "run", "dev", "-w", "--json"], x)).toEqual({
      action: "add",
      target: { kind: "branch", name: "other" },
      label: "web",
      command: "bun run dev -w --json",
    });
    expect(parsePaneCommandArgs(["ls"], x)).toEqual({ action: "list", target: x });
    expect(parsePaneCommandArgs(["read", "web"], x)).toEqual({ action: "read", target: x, label: "web" });
    expect(parsePaneCommandArgs(["read", "web", "--lines", "200"], x)).toEqual({
      action: "read",
      target: x,
      label: "web",
      lines: 200,
    });
    expect(parsePaneCommandArgs(["rm", "web"], x)).toEqual({ action: "remove", target: x, label: "web" });
  });

  it("rejects usage errors", () => {
    expect(() => parsePaneCommandArgs([], x)).toThrow("Missing subcommand: add|ls|read|rm");
    expect(() => parsePaneCommandArgs(["start", "web"], x)).toThrow("Unknown pane subcommand: start");
    expect(() => parsePaneCommandArgs(["add", "web"], x)).toThrow("Missing command");
    expect(() => parsePaneCommandArgs(["add", "web", "--", " "], x)).toThrow("Missing command");
    expect(() => parsePaneCommandArgs(["add", "--", "bun"], x)).toThrow("Missing required argument: <label>");
    expect(() => parsePaneCommandArgs(["add", "Web", "--", "bun"], x)).toThrow("Invalid label");
    expect(() => parsePaneCommandArgs(["add", "web", "--lines", "5", "--", "bun"], x)).toThrow(
      'The "add" subcommand does not take --lines',
    );
    expect(() => parsePaneCommandArgs(["rm", "web", "--", "bun"], x)).toThrow(
      'The "rm" subcommand does not take a command',
    );
    expect(() => parsePaneCommandArgs(["read", "web", "--lines", "0"], x)).toThrow("Invalid line count: 0");
    expect(() => parsePaneCommandArgs(["ls", "extra"], x)).toThrow("Unexpected argument: extra");
    expect(() => parsePaneCommandArgs(["ls"], null)).toThrow("--worktree");
    expect(parsePaneCommandArgs(["--help"], null)).toBeNull();
  });
});

describe("runWorktreeCommand pane", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const webPane = {
    label: "web",
    paneId: "%7",
    source: "command",
    running: true,
    exitCode: null,
    command: "bun run dev",
    lines: ["listening on :4100"],
  };

  const runPane = async (args: string[], respond: (call: string) => Response, json = false) => {
    const calls = stubProjectApi((call) => respond(call));
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runWorktreeCommand(
      { command: "pane", args, projectDir: "/repo", port: 5111, json },
      {
        resolveServedProject: async () => "myproject",
        resolveDefaultWorktreeTarget: () => ({ kind: "id", id: "wt_search" }),
        stdout: (msg) => stdout.push(msg),
        stderr: (msg) => stderr.push(msg),
      },
    );
    return { exitCode, calls, stdout, stderr };
  };

  it("add prints only the pane id", async () => {
    const { exitCode, calls, stdout } = await runPane(["add", "web", "--", "bun", "run", "dev"], () =>
      Response.json(webPane),
    );
    expect(exitCode).toBe(0);
    expect(stdout).toEqual(["%7"]);
    expect(calls).toEqual([
      { call: "POST /worktrees/wt_search/panes", body: { label: "web", command: "bun run dev" } },
    ]);
  });

  it("add fails with the exit code and last lines of a command that exited right away", async () => {
    const exited = { ...webPane, running: false, exitCode: 127, lines: ["sh: bun: not found"] };
    const { exitCode, stdout, stderr } = await runPane(["add", "web", "--", "bun"], () => Response.json(exited));
    expect(exitCode).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(['error: Pane "web" exited (127) right after starting:\nsh: bun: not found']);
  });

  it("add --json prints the pane of a command that exited right away, then exits 1", async () => {
    const exited = { ...webPane, running: false, exitCode: 127, lines: ["sh: bun: not found"] };
    const { exitCode, stdout, stderr } = await runPane(["add", "web", "--", "bun"], () => Response.json(exited), true);
    expect(exitCode).toBe(1);
    expect(stdout.map((line) => JSON.parse(line))).toEqual([exited]);
    expect(stderr).toEqual([]);
  });

  it("maps a conflict to exit 4 and an unknown pane to exit 3", async () => {
    const conflict = await runPane(["add", "web", "--", "bun"], () =>
      Response.json({ error: 'Pane "web" is already running; rm it first: webmux pane rm web' }, { status: 409 }),
    );
    expect(conflict.exitCode).toBe(4);
    expect(conflict.stderr).toEqual(['error: Pane "web" is already running; rm it first: webmux pane rm web']);
    const missing = await runPane(["read", "web"], () =>
      Response.json({ error: 'No pane labelled "web" in feature/search' }, { status: 404 }),
    );
    expect(missing.exitCode).toBe(3);
  });

  it("read prints the status line, then the last lines", async () => {
    const exited = { ...webPane, running: false, exitCode: 1, lines: ["Error: boom", "  at main"] };
    const { exitCode, calls, stdout } = await runPane(["read", "web", "--lines", "20"], () => Response.json(exited));
    expect(exitCode).toBe(0);
    expect(calls.map(({ call }) => call)).toEqual(["GET /worktrees/wt_search/panes/web/output?lines=20"]);
    expect(stdout).toEqual(["[exited (1)]", "Error: boom", "  at main"]);
  });

  it("ls prints a table with the status and source of each pane", async () => {
    const panes = [
      { label: "agent", paneId: "%0", source: "profile", running: true, exitCode: null, command: null },
      { label: "web", paneId: "%7", source: "command", running: false, exitCode: null, command: "bun run dev" },
    ];
    const { stdout } = await runPane(["ls"], () => Response.json({ panes }));
    expect(stdout).toEqual([
      "label\tstatus\tsource\tcommand",
      "agent\trunning\tprofile\t-",
      "web\texited\tcommand\tbun run dev",
    ]);
  });

  it("rm reports the removed label, and fails when processes survived", async () => {
    const removed = await runPane(["rm", "web"], () => Response.json({ removed: "web", processesLeft: false }));
    expect(removed.exitCode).toBe(0);
    expect(removed.calls.map(({ call }) => call)).toEqual(["DELETE /worktrees/wt_search/panes/web"]);
    expect(removed.stdout).toEqual(["Removed web"]);

    const survived = await runPane(["rm", "web"], () => Response.json({ removed: "web", processesLeft: true }));
    expect(survived.exitCode).toBe(1);
    expect(survived.stderr).toEqual(['error: Closed pane "web", but some of its processes survived SIGKILL']);
  });

  it("prints one JSON object per subcommand with --json", async () => {
    const add = await runPane(["add", "web", "--", "bun"], () => Response.json(webPane), true);
    expect(JSON.parse(add.stdout[0])).toEqual(webPane);
    const read = await runPane(["read", "web"], () => Response.json(webPane), true);
    expect(JSON.parse(read.stdout[0])).toEqual(webPane);
    const rm = await runPane(["rm", "web"], () => Response.json({ removed: "web", processesLeft: false }), true);
    expect(JSON.parse(rm.stdout[0])).toEqual({ removed: "web" });
    const usage = await runPane(["add", "web"], () => Response.json({}), true);
    expect(usage.exitCode).toBe(2);
    expect(JSON.parse(usage.stdout[0])).toMatchObject({ error: { code: "usage" } });
  });
});
