import { afterEach, describe, expect, it } from "bun:test";
import type { AgentSummary } from "@webmux/api-contract";
import { agentStreamsConversation, parseOneshotArgs, runOneshot } from "./oneshot";

describe("parseOneshotArgs", () => {
  it("requires --prompt for new oneshots", () => {
    expect(() => parseOneshotArgs(["feature/search"])).toThrow("oneshot requires --prompt");
  });

  it("parses positional branch and prompt", () => {
    const parsed = parseOneshotArgs(["feature/search", "--prompt", "Fix bug"]);
    expect(parsed?.body.branch).toBe("feature/search");
    expect(parsed?.body.prompt).toBe("Fix bug");
    expect(parsed?.resume).toBe(false);
  });

  it("parses --keep-open", () => {
    const parsed = parseOneshotArgs(["feature/search", "--prompt", "Fix bug", "--keep-open"]);
    expect(parsed?.keepOpen).toBe(true);
  });

  it("rejects --resume without --prompt", () => {
    expect(() => parseOneshotArgs(["--resume", "feature/search"]))
      .toThrow("--resume requires --prompt");
  });

  it("parses --resume with follow-up prompt", () => {
    const parsed = parseOneshotArgs(["--resume", "feature/search", "--prompt", "you're stuck, continue"]);
    expect(parsed?.resume).toBe(true);
    expect(parsed?.prompt).toBe("you're stuck, continue");
  });

  it("rejects --resume without a branch", () => {
    expect(() => parseOneshotArgs(["--resume="])).toThrow("--resume requires a branch name");
  });

  it("rejects positional branch combined with --resume of a different branch", () => {
    expect(() => parseOneshotArgs(["other", "--resume", "feature/search", "--prompt", "x"]))
      .toThrow("Cannot pass both a positional branch and --resume");
  });

  it("parses agent, base, profile, env overrides", () => {
    const parsed = parseOneshotArgs([
      "feature/search",
      "--prompt", "Fix bug",
      "--agent", "codex",
      "--base", "main",
      "--profile", "sandbox",
      "--env", "FOO=bar",
      "--env=BAZ=qux",
    ]);
    expect(parsed?.body.agent).toBe("codex");
    expect(parsed?.body.baseBranch).toBe("main");
    expect(parsed?.body.profile).toBe("sandbox");
    expect(parsed?.body.envOverrides).toEqual({ FOO: "bar", BAZ: "qux" });
  });

  it("returns null for --help", () => {
    expect(parseOneshotArgs(["--help"])).toBeNull();
  });

  it("rejects the removed --linear and --branch options", () => {
    expect(() => parseOneshotArgs(["--prompt", "Fix", "--linear", "ENG-42"])).toThrow("Unknown option: --linear");
    expect(() => parseOneshotArgs(["--prompt", "Fix", "--branch", "feat/override"])).toThrow("Unknown option: --branch");
  });
});

describe("agentStreamsConversation", () => {
  function agent(id: string, conversationHistory: boolean): AgentSummary {
    return {
      id,
      label: id,
      kind: "builtin",
      capabilities: {
        terminal: true,
        inAppChat: conversationHistory,
        conversationHistory,
        interrupt: conversationHistory,
        resume: true,
      },
    };
  }

  const agents = [agent("claude", true), agent("codex", true), agent("opencode", false), agent("pi", false)];

  it("streams for agents with a readable transcript", () => {
    expect(agentStreamsConversation(agents, "claude")).toBe(true);
    expect(agentStreamsConversation(agents, "codex")).toBe(true);
  });

  it("skips streaming for agents without one, and for unknown or missing agents", () => {
    expect(agentStreamsConversation(agents, "opencode")).toBe(false);
    expect(agentStreamsConversation(agents, "pi")).toBe(false);
    expect(agentStreamsConversation(agents, "gemini")).toBe(false);
    expect(agentStreamsConversation(agents, null)).toBe(false);
  });
});

describe("runOneshot --resume", () => {
  const originalFetch = globalThis.fetch;
  const originalWrite = process.stderr.write;
  const originalStdoutWrite = process.stdout.write;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.stderr.write = originalWrite;
    process.stdout.write = originalStdoutWrite;
  });

  /** Fake server: opening a worktree fails so the run stops right after the open call. */
  function stubServer(calls: string[]): void {
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
      return Response.json({ error: "stop here" }, { status: 409 });
    }, { preconnect: originalFetch.preconnect });
  }

  /** One served project `myproject` with one worktree `feature/search` whose id is `wt_1`. */
  const deps = {
    resolveServedProject: async (): Promise<string> => "myproject",
    findWorktreeId: async (branch: string): Promise<string | null> => branch === "feature/search" ? "wt_1" : null,
  };

  function captureStderr(): string[] {
    const lines: string[] = [];
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string) => {
      lines.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    return lines;
  }

  it("opens the resumed worktree by its id", async () => {
    const calls: string[] = [];
    stubServer(calls);
    captureStderr();
    const parsed = parseOneshotArgs(["--resume", "feature/search", "--prompt", "Keep going"]);
    if (!parsed) throw new Error("expected parsed args");

    expect(await runOneshot(parsed, 5111, deps)).toBe(4);
    expect(calls).toContain("POST /api/projects/myproject/worktrees/wt_1/open");
  });

  it("names the typed branch when no worktree matches it", async () => {
    const calls: string[] = [];
    stubServer(calls);
    const stderr = captureStderr();
    const parsed = parseOneshotArgs(["--resume", "feature/missing", "--prompt", "Keep going"]);
    if (!parsed) throw new Error("expected parsed args");

    expect(await runOneshot(parsed, 5111, deps)).toBe(3);
    expect(calls.some((call) => call.endsWith("/open"))).toBe(false);
    expect(stderr.join("")).toBe("error: Worktree not found: feature/missing\n");
  });

  /** Fake server: opening works and `wt_1` (renamed to `feature/renamed`) reads with `fields`
   *  (a function gets the 1-based index of each worktree listing). */
  function stubRunningServer(calls: string[], fields: Record<string, unknown> | ((read: number) => Record<string, unknown>)): void {
    let reads = 0;
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.pathname}`);
      if (method === "POST" && url.pathname.endsWith("/open")) return Response.json({ ok: true });
      if (url.pathname.endsWith("/worktrees") || url.pathname.endsWith("/project")) {
        reads += 1;
        return Response.json({
          pendingCreations: [],
          worktrees: [
            { id: "wt_other", branch: "feature/search", mux: true, status: "running", prs: [], oneshot: null, oneshotOutcome: null, agentName: null },
            { id: "wt_1", branch: "feature/renamed", mux: true, status: "running", prs: [], oneshot: null, agentName: null, ...(typeof fields === "function" ? fields(reads) : fields) },
          ],
        });
      }
      return Response.json({ error: "unavailable" }, { status: 503 });
    }, { preconnect: originalFetch.preconnect });
  }

  function captureOutput(): { stdout: string[]; stderr: string[] } {
    const stdout: string[] = [];
    const stderr: string[] = [];
    process.stdout.write = ((chunk: string) => {
      stdout.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string) => {
      stderr.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    return { stdout, stderr };
  }

  async function runResume(): Promise<number> {
    const parsed = parseOneshotArgs(["--resume", "feature/search", "--prompt", "Keep going"]);
    if (!parsed) throw new Error("expected parsed args");
    return await runOneshot(parsed, 5111, deps);
  }

  it("follows the run by worktree id after its branch is renamed", async () => {
    const calls: string[] = [];
    stubRunningServer(calls, { oneshotOutcome: { kind: "agentFinished", agentStatus: "stopped", prOpened: false } });
    const output = captureOutput();

    expect(await runResume()).toBe(1);
    expect(output.stderr.join("")).toContain("[error] agent stopped without opening a PR");
    expect(calls).toContain("POST /api/projects/myproject/worktrees/wt_1/open");
  });

  it("exits 0 with the PR when the server reports the agent finished after opening one", async () => {
    stubRunningServer([], {
      prs: [{ number: 7, url: "https://github.com/o/r/pull/7", state: "open" }],
      oneshotOutcome: { kind: "agentFinished", agentStatus: "idle", prOpened: true },
    });
    const output = captureOutput();

    expect(await runResume()).toBe(0);
    const stdout = output.stdout.join("");
    expect(stdout).toContain("[event] PR #7 opened: https://github.com/o/r/pull/7");
    expect(stdout).toContain("[event] agent idle after opening PR — exiting");
    expect(stdout.indexOf("PR #7 opened")).toBeLessThan(stdout.indexOf("agent idle after opening PR"));
  });

  it("exits 0 when the server reports the user took over", async () => {
    stubRunningServer([], { oneshotOutcome: { kind: "userTookOver" } });
    const output = captureOutput();

    expect(await runResume()).toBe(0);
    expect(output.stdout.join("")).toContain("[event] user took over from the browser — exiting");
  });

  it("exits 0 when the server reports the session closed", async () => {
    stubRunningServer([], { oneshotOutcome: { kind: "sessionClosed" } });
    const output = captureOutput();

    expect(await runResume()).toBe(0);
    expect(output.stdout.join("")).toContain("[event] session closed — exiting");
  });

  it("exits 1 when the watcher disarms without an outcome", async () => {
    stubRunningServer([], (read) => ({
      oneshot: read <= 2 ? { autoCloseOnDone: true } : null,
      oneshotOutcome: null,
    }));
    const output = captureOutput();

    expect(await runResume()).toBe(1);
    expect(output.stderr.join("")).toContain("[error] oneshot watcher disarmed without an outcome");
  }, 20_000);
});
