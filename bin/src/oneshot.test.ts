import { afterEach, describe, expect, it } from "bun:test";
import type { AgentSummary, AgentsUiConversationMessage, ProjectWorktreeSnapshot } from "@webmux/api-contract";
import {
  agentStreamsConversation,
  parseOneshotArgs,
  printNewMessages,
  reportOneshotEnd,
  resolveOneshotPrompt,
  runOneshot,
  runOneshotCommand,
  type ConversationPrintState,
} from "./oneshot";

describe("parseOneshotArgs", () => {
  it("requires --prompt for new oneshots", () => {
    expect(() => parseOneshotArgs(["feature/search"])).toThrow("oneshot requires --prompt");
  });

  it("parses positional branch and prompt", () => {
    const parsed = parseOneshotArgs(["feature/search", "--prompt", "Fix bug"]);
    expect(parsed?.body.branch).toBe("feature/search");
    expect(parsed?.body.prompt).toBe("Fix bug");
    expect(parsed?.json).toBe(false);
  });

  it("parses --keep-open", () => {
    const parsed = parseOneshotArgs(["feature/search", "--prompt", "Fix bug", "--keep-open"]);
    expect(parsed?.keepOpen).toBe(true);
  });

  it("parses a worktree to resume with a follow-up prompt, and a missing positional", () => {
    expect(parseOneshotArgs(["feature/search", "--prompt", "you're stuck, continue"])?.prompt).toBe(
      "you're stuck, continue",
    );
    expect(parseOneshotArgs(["--prompt", "Fix bug"])?.branch).toBeNull();
  });

  it("rejects the removed --resume option", () => {
    expect(() => parseOneshotArgs(["--resume", "feature/search", "--prompt", "x"])).toThrow("Unknown option: --resume");
  });

  it("accepts --json after the command", () => {
    expect(parseOneshotArgs(["feature/search", "--prompt", "Fix bug", "--json"])?.json).toBe(true);
  });

  it("reads a - prompt from stdin", async () => {
    const parsed = parseOneshotArgs(["feature/search", "--prompt", "-"]);
    if (!parsed) throw new Error("expected parsed args");
    const resolved = await resolveOneshotPrompt(parsed, async () => "from stdin\n");
    expect(resolved.prompt).toBe("from stdin");
    expect(resolved.body.prompt).toBe("from stdin");
  });

  it("rejects an empty stdin prompt", async () => {
    const parsed = parseOneshotArgs(["feature/search", "--prompt", "-"]);
    if (!parsed) throw new Error("expected parsed args");
    await expect(resolveOneshotPrompt(parsed, async () => "\n")).rejects.toThrow("--prompt cannot be empty");
  });

  it("parses agent, base, profile, env overrides", () => {
    const parsed = parseOneshotArgs([
      "feature/search",
      "--prompt",
      "Fix bug",
      "--agent",
      "codex",
      "--base",
      "main",
      "--profile",
      "sandbox",
      "--env",
      "FOO=bar",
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
    expect(() => parseOneshotArgs(["--prompt", "Fix", "--branch", "feat/override"])).toThrow(
      "Unknown option: --branch",
    );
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

describe("runOneshot on an existing worktree", () => {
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
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
        return Response.json({ error: "stop here" }, { status: 409 });
      },
      { preconnect: originalFetch.preconnect },
    );
  }

  /** One served project `myproject` where `feature/search` names worktree `wt_1`, since renamed to `feature/renamed`. */
  const deps = {
    resolveServedProject: async (): Promise<string> => "myproject",
    findWorktree: async (ref: string): Promise<ProjectWorktreeSnapshot | null> =>
      ref === "feature/search" ? ({ id: "wt_1", branch: "feature/renamed" } as ProjectWorktreeSnapshot) : null,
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
    const parsed = parseOneshotArgs(["feature/search", "--prompt", "Keep going"]);
    if (!parsed) throw new Error("expected parsed args");

    expect(await runOneshot(parsed, 5111, deps)).toBe(4);
    expect(calls).toContain("POST /api/projects/myproject/worktrees/wt_1/open");
  });

  it("creates the worktree, naming the typed branch, when none matches it", async () => {
    const calls: string[] = [];
    stubServer(calls);
    const stderr = captureStderr();
    const parsed = parseOneshotArgs(["feature/missing", "--prompt", "Keep going"]);
    if (!parsed) throw new Error("expected parsed args");

    expect(await runOneshot(parsed, 5111, deps)).toBe(4);
    expect(calls.some((call) => call.endsWith("/open"))).toBe(false);
    expect(calls).toContain("POST /api/projects/myproject/worktrees");
    expect(stderr.join("")).toContain("error: ");
  });

  it("fails with exit 3, creating nothing, for a worktree id that matches no worktree", async () => {
    for (const ref of ["0b6f3c1e-8d2a-4f7b-9c3e-5a1d2e4f6b7c", "u-0123456789abcdef"]) {
      const calls: string[] = [];
      stubServer(calls);
      const stderr = captureStderr();
      const parsed = parseOneshotArgs([ref, "--prompt", "Keep going"]);
      if (!parsed) throw new Error("expected parsed args");

      expect(await runOneshot(parsed, 5111, deps)).toBe(3);
      expect(calls).toEqual([]);
      expect(stderr.join("")).toContain(`error: Worktree not found: ${ref}`);
    }
  });

  /** Fake server: opening works and `wt_1` (renamed to `feature/renamed`) reads with `fields`
   *  (a function gets the 1-based index of each worktree listing). */
  function stubRunningServer(
    calls: string[],
    fields: Record<string, unknown> | ((read: number) => Record<string, unknown>),
  ): void {
    let reads = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        calls.push(`${method} ${url.pathname}`);
        if (method === "POST" && url.pathname.endsWith("/open")) return Response.json({ ok: true });
        if (url.pathname.endsWith("/worktrees") || url.pathname.endsWith("/project")) {
          reads += 1;
          return Response.json({
            pendingCreations: [],
            worktrees: [
              {
                id: "wt_other",
                branch: "feature/search",
                mux: true,
                status: "running",
                prs: [],
                oneshot: null,
                oneshotOutcome: null,
                agentName: null,
              },
              {
                id: "wt_1",
                branch: "feature/renamed",
                mux: true,
                status: "running",
                prs: [],
                oneshot: null,
                agentName: null,
                ...(typeof fields === "function" ? fields(reads) : fields),
              },
            ],
          });
        }
        return Response.json({ error: "unavailable" }, { status: 503 });
      },
      { preconnect: originalFetch.preconnect },
    );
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

  async function runResume(extraArgs: string[] = []): Promise<number> {
    const parsed = parseOneshotArgs(["feature/search", "--prompt", "Keep going", ...extraArgs]);
    if (!parsed) throw new Error("expected parsed args");
    return await runOneshot(parsed, 5111, deps);
  }

  it("follows the run by worktree id after its branch is renamed", async () => {
    const calls: string[] = [];
    stubRunningServer(calls, { oneshotOutcome: { kind: "agentFinished", agentStatus: "stopped", prOpened: false } });
    const output = captureOutput();

    expect(await runResume()).toBe(10);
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

  it("exits 11 when the server reports the user took over", async () => {
    stubRunningServer([], { oneshotOutcome: { kind: "userTookOver" } });
    const output = captureOutput();

    expect(await runResume()).toBe(11);
    expect(output.stdout.join("")).toContain("[event] user took over from the browser — exiting");
  });

  it("exits 12 when the server reports the session closed", async () => {
    stubRunningServer([], { oneshotOutcome: { kind: "sessionClosed" } });
    const output = captureOutput();

    expect(await runResume()).toBe(12);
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

  function ndjson(output: { stdout: string[] }): Record<string, unknown>[] {
    return output.stdout
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it("prints NDJSON with --json: started, pr, then the outcome last", async () => {
    stubRunningServer([], {
      prs: [{ number: 7, url: "https://github.com/o/r/pull/7", state: "open" }],
      oneshotOutcome: { kind: "agentFinished", agentStatus: "idle", prOpened: true },
    });
    const output = captureOutput();

    expect(await runResume(["--json"])).toBe(0);
    expect(ndjson(output)).toEqual([
      { type: "started", worktree: "wt_1", branch: "feature/renamed", resumed: true },
      { type: "pr", number: 7, url: "https://github.com/o/r/pull/7", state: "opened" },
      {
        type: "outcome",
        kind: "agentFinished",
        prOpened: true,
        exitCode: 0,
        agentStatus: "idle",
        prs: [{ number: 7, url: "https://github.com/o/r/pull/7", state: "open" }],
      },
    ]);
    expect(output.stderr.join("")).toContain("no readable transcript");
  });

  it("ends --json with an outcome of the matching kind and exit code", async () => {
    stubRunningServer([], { oneshotOutcome: { kind: "userTookOver" } });
    const output = captureOutput();

    expect(await runResume(["--json"])).toBe(11);
    expect(ndjson(output).at(-1)).toEqual({
      type: "outcome",
      kind: "userTookOver",
      prOpened: false,
      prs: [],
      exitCode: 11,
    });
  });

  it("ends --json with a disarmed outcome and exit 1 when the watcher disarms without an outcome", async () => {
    stubRunningServer([], (read) => ({ oneshot: read <= 2 ? { autoCloseOnDone: true } : null, oneshotOutcome: null }));
    const output = captureOutput();

    expect(await runResume(["--json"])).toBe(1);
    expect(ndjson(output).at(-1)).toMatchObject({
      type: "outcome",
      kind: "disarmed",
      exitCode: 1,
      message: "oneshot watcher disarmed without an outcome",
    });
  }, 20_000);

  it("reports a failure before the run starts as one NDJSON outcome line", async () => {
    stubServer([]);
    const output = captureOutput();

    expect(await runResume(["--json"])).toBe(4);
    expect(output.stdout.join("").trimEnd().split("\n")).toHaveLength(1);
    expect(ndjson(output)).toEqual([
      { type: "outcome", kind: "error", prOpened: false, prs: [], exitCode: 4, message: expect.any(String) },
    ]);
  });

  /** Sends SIGINT once `ready` holds, polling every 50ms. */
  function interruptWhen(ready: () => boolean): void {
    const timer = setInterval(() => {
      if (!ready()) return;
      clearInterval(timer);
      process.emit("SIGINT");
    }, 50);
  }

  it("prints only the interrupted and resume lines on Ctrl-C, naming the real branch", async () => {
    const calls: string[] = [];
    stubRunningServer(calls, { oneshot: { autoCloseOnDone: true }, oneshotOutcome: null });
    const output = captureOutput();
    interruptWhen(() => calls.filter((call) => call.startsWith("GET")).length >= 3);

    expect(await runResume()).toBe(130);
    const stdout = output.stdout.join("");
    expect(stdout).toContain("[event] interrupted — worktree feature/renamed keeps running");
    expect(stdout).toContain("resume with: webmux oneshot feature/renamed");
    expect(output.stderr.join("")).not.toContain("[error]");
    expect(process.listenerCount("SIGINT")).toBe(0);
  });

  it("ends --json with an interrupted outcome on Ctrl-C before the run starts", async () => {
    const output = captureOutput();
    const parsed = parseOneshotArgs(["feature/search", "--prompt", "Keep going", "--json"]);
    if (!parsed) throw new Error("expected parsed args");
    let resolving = false;
    interruptWhen(() => resolving);

    const code = await runOneshot(parsed, 5111, {
      ...deps,
      resolveServedProject: () => {
        resolving = true;
        return new Promise<string>(() => {});
      },
    });
    expect(code).toBe(130);
    expect(ndjson(output)).toEqual([{ type: "outcome", kind: "interrupted", prOpened: false, prs: [], exitCode: 130 }]);
    expect(process.listenerCount("SIGINT")).toBe(0);
  });

  it("reports a usage error as JSON when --json is given to runOneshotCommand", async () => {
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (line: string) => void lines.push(line);

    try {
      expect(await runOneshotCommand(["feature/search"], 5111, { json: true })).toBe(2);
    } finally {
      console.log = originalLog;
    }
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      type: "outcome",
      kind: "error",
      prOpened: false,
      prs: [],
      exitCode: 2,
      message: "oneshot requires --prompt",
    });
  });
});

describe("printNewMessages in json mode", () => {
  const message = (
    id: string,
    status: AgentsUiConversationMessage["status"],
    text: string,
  ): AgentsUiConversationMessage => ({
    id,
    turnId: "t1",
    order: 0,
    role: "assistant",
    text,
    status,
    createdAt: null,
    kind: "text",
  });

  it("emits each completed message once and waits for in-progress ones to complete", () => {
    const events: unknown[] = [];
    const state: ConversationPrintState = {
      printedMessageIds: new Set(),
      streamingItemId: null,
      streamingText: "",
      streamingTurnId: null,
      streamingNeedsHeader: false,
      lastStreamRevision: 0,
      emit: (event) => void events.push(event),
    };

    printNewMessages(state, [message("m1", "inProgress", "Hel")]);
    expect(events).toEqual([]);
    printNewMessages(state, [message("m1", "completed", "Hello"), message("m2", "completed", "  ")]);
    printNewMessages(state, [message("m1", "completed", "Hello")]);
    expect(events).toEqual([{ type: "message", role: "assistant", kind: "text", text: "Hello" }]);
  });

  it("emits a message that started empty once it completes", () => {
    const events: unknown[] = [];
    const state: ConversationPrintState = {
      printedMessageIds: new Set(),
      streamingItemId: null,
      streamingText: "",
      streamingTurnId: null,
      streamingNeedsHeader: false,
      lastStreamRevision: 0,
      emit: (event) => void events.push(event),
    };

    printNewMessages(state, [message("m1", "inProgress", "")]);
    printNewMessages(state, [message("m1", "completed", "Hello")]);
    expect(events).toEqual([{ type: "message", role: "assistant", kind: "text", text: "Hello" }]);
  });
});

describe("reportOneshotEnd", () => {
  it("prints nothing for an interrupt, whose lines the signal handler prints", () => {
    expect(reportOneshotEnd({ kind: "interrupted", exitCode: 130 }, null)).toBeNull();
  });
});
