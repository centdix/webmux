import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildProjectSessionName,
  buildWorktreeTmuxTarget,
  buildWorktreeWindowName,
  chooseUtf8Locale,
  parsePaneSummaries,
  parseWindowSummaries,
  pickTmuxLocale,
  sanitizeTmuxNameSegment,
} from "../adapters/tmux";

const isolatedTmuxScriptPath = new URL("../../../scripts/run-with-isolated-tmux.sh", import.meta.url).pathname;

function buildEnv(overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return {
    ...env,
    ...overrides,
  };
}

function read(args: string[], env?: Record<string, string>): string {
  const result = Bun.spawnSync(args, { env, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    const stderr = new TextDecoder().decode(result.stderr).trim();
    throw new Error(`${args.join(" ")} failed: ${stderr || `exit ${result.exitCode}`}`);
  }

  return new TextDecoder().decode(result.stdout).trim();
}

function readWithIsolatedTmux(args: string[], env?: Record<string, string>): string {
  return read(["bash", isolatedTmuxScriptPath, ...args], env);
}

interface LayoutResult {
  globalPaneBaseIndex: string;
  relatedPaneIndexes: string[];
  unrelatedPaneIndexes: string[];
}

interface ManagedSessionResult {
  sessions: string[];
  destroyUnattached: string;
}

function parseLayoutResult(output: string): LayoutResult {
  const value: unknown = JSON.parse(output);
  if (!value || typeof value !== "object") {
    throw new Error("layout result must be an object");
  }

  const { globalPaneBaseIndex, relatedPaneIndexes, unrelatedPaneIndexes } = value as {
    globalPaneBaseIndex?: unknown;
    relatedPaneIndexes?: unknown;
    unrelatedPaneIndexes?: unknown;
  };

  if (typeof globalPaneBaseIndex !== "string") {
    throw new Error("layout result globalPaneBaseIndex must be a string");
  }
  if (!Array.isArray(relatedPaneIndexes) || !relatedPaneIndexes.every((entry) => typeof entry === "string")) {
    throw new Error("layout result relatedPaneIndexes must be a string array");
  }
  if (!Array.isArray(unrelatedPaneIndexes) || !unrelatedPaneIndexes.every((entry) => typeof entry === "string")) {
    throw new Error("layout result unrelatedPaneIndexes must be a string array");
  }

  return {
    globalPaneBaseIndex,
    relatedPaneIndexes,
    unrelatedPaneIndexes,
  };
}

function parseManagedSessionResult(output: string): ManagedSessionResult {
  const value: unknown = JSON.parse(output);
  if (!value || typeof value !== "object") {
    throw new Error("managed session result must be an object");
  }

  const { sessions, destroyUnattached } = value as {
    sessions?: unknown;
    destroyUnattached?: unknown;
  };

  if (!Array.isArray(sessions) || !sessions.every((entry) => typeof entry === "string")) {
    throw new Error("managed session result sessions must be a string array");
  }
  if (typeof destroyUnattached !== "string") {
    throw new Error("managed session result destroyUnattached must be a string");
  }

  return {
    sessions,
    destroyUnattached,
  };
}

function parseGlobalEnvResult(output: string): { hasLeaked: boolean; hasKept: boolean } {
  const value: unknown = JSON.parse(output);
  if (!value || typeof value !== "object") {
    throw new Error("global env result must be an object");
  }
  const { hasLeaked, hasKept } = value as { hasLeaked?: unknown; hasKept?: unknown };
  if (typeof hasLeaked !== "boolean" || typeof hasKept !== "boolean") {
    throw new Error("global env result must have boolean hasLeaked and hasKept");
  }
  return { hasLeaked, hasKept };
}

describe("sanitizeTmuxNameSegment", () => {
  it("normalizes arbitrary path-like input", () => {
    expect(sanitizeTmuxNameSegment("Workmux Web/Desktop")).toBe("workmux-web-desktop");
  });

  it("falls back to x for empty sanitization", () => {
    expect(sanitizeTmuxNameSegment("////")).toBe("x");
  });
});

describe("buildProjectSessionName", () => {
  it("is deterministic for the same repo root", () => {
    const a = buildProjectSessionName("/tmp/my-project");
    const b = buildProjectSessionName("/tmp/my-project");
    expect(a).toBe(b);
  });

  it("changes across different repo roots", () => {
    expect(buildProjectSessionName("/tmp/project-a")).not.toBe(buildProjectSessionName("/tmp/project-b"));
  });
});

describe("buildWorktreeWindowName", () => {
  it("uses the wm- prefix", () => {
    expect(buildWorktreeWindowName("feature/search")).toBe("wm-feature/search");
  });
});

describe("buildWorktreeTmuxTarget", () => {
  it("targets the worktree's window by exact name in the project session", () => {
    const session = buildProjectSessionName("/tmp/project-a");
    expect(buildWorktreeTmuxTarget("/tmp/project-a", "feature/search")).toEqual({
      session,
      windowTarget: `${session}:=wm-feature/search`,
    });
  });
});

describe("parseWindowSummaries", () => {
  it("parses tmux list-windows output with the worktree id anchor", () => {
    const output = [
      "wm-project-a1b2c3d4\twm-main\t2\twt_main\tmain",
      "wm-project-a1b2c3d4\twm-feature/search\t3\twt_search\tmain",
      "wm-project-a1b2c3d4\twm-feature/search-tabs\t1\twt_search\tparking",
    ].join("\n");

    expect(parseWindowSummaries(output)).toEqual([
      {
        sessionName: "wm-project-a1b2c3d4",
        windowName: "wm-main",
        paneCount: 2,
        worktreeId: "wt_main",
        role: "main",
      },
      {
        sessionName: "wm-project-a1b2c3d4",
        windowName: "wm-feature/search",
        paneCount: 3,
        worktreeId: "wt_search",
        role: "main",
      },
      {
        sessionName: "wm-project-a1b2c3d4",
        windowName: "wm-feature/search-tabs",
        paneCount: 1,
        worktreeId: "wt_search",
        role: "parking",
      },
    ]);
  });

  it("treats unset tmux user options as null without dropping the window", () => {
    // An unset @option renders as an empty field — e.g. a window created before the anchor
    // existed, or a plain user-made window. It must still parse.
    const output = "wm-project-a1b2c3d4\twm-legacy\t1\t\t";

    expect(parseWindowSummaries(output)).toEqual([
      {
        sessionName: "wm-project-a1b2c3d4",
        windowName: "wm-legacy",
        paneCount: 1,
        worktreeId: null,
        role: null,
      },
    ]);
  });
});

describe("parsePaneSummaries", () => {
  it("parses list-panes output, a command keeping its tabs-free text and unset options as null", () => {
    const output = [
      "%0\t@1\t0\t0\t0\t120\t40\t0\t\t4242\tagent\t",
      "%3\t@1\t1\t121\t0\t60\t40\t1\t2\t4300\tweb\tbun run dev",
      "%4\t@1\t2\t121\t21\t60\t19\t0\t\t4310\t\t",
    ].join("\n");

    expect(parsePaneSummaries(output)).toEqual([
      {
        paneId: "%0",
        windowId: "@1",
        index: 0,
        left: 0,
        top: 0,
        width: 120,
        height: 40,
        label: "agent",
        command: null,
        dead: false,
        exitStatus: null,
        pid: 4242,
      },
      {
        paneId: "%3",
        windowId: "@1",
        index: 1,
        left: 121,
        top: 0,
        width: 60,
        height: 40,
        label: "web",
        command: "bun run dev",
        dead: true,
        exitStatus: 2,
        pid: 4300,
      },
      {
        paneId: "%4",
        windowId: "@1",
        index: 2,
        left: 121,
        top: 21,
        width: 60,
        height: 19,
        label: null,
        command: null,
        dead: false,
        exitStatus: null,
        pid: 4310,
      },
    ]);
  });
});

describe("BunTmuxGateway worktree id anchor", () => {
  it("round-trips the anchor through listWindows and preserves it across a rename", async () => {
    // The whole fix rests on two tmux behaviours: a window user option is readable back via a
    // list-windows format string, and it survives rename-window. Prove both against real tmux.
    const testRoot = await mkdtemp(join(tmpdir(), "webmux-anchor-"));
    const projectRoot = join(testRoot, "repo");
    await mkdir(projectRoot, { recursive: true });

    const runnerPath = join(testRoot, "run-anchor.ts");
    const tmuxModuleUrl = new URL("../adapters/tmux.ts", import.meta.url).href;

    await Bun.write(
      runnerPath,
      [
        `import { BunTmuxGateway, WM_WORKTREE_ID_OPTION, WM_WINDOW_ROLE_OPTION } from ${JSON.stringify(tmuxModuleUrl)};`,
        "",
        "const projectRoot = process.argv[2];",
        'if (!projectRoot) throw new Error("expected projectRoot");',
        "",
        "const gateway = new BunTmuxGateway();",
        'const session = "anchor-session";',
        "await gateway.ensureServer();",
        "await gateway.ensureSession(session, projectRoot);",
        'await gateway.createWindow({ sessionName: session, windowName: "wm-old", cwd: projectRoot });',
        'await gateway.setWindowOption(session, "wm-old", WM_WORKTREE_ID_OPTION, "wt_anchor");',
        'await gateway.setWindowOption(session, "wm-old", WM_WINDOW_ROLE_OPTION, "main");',
        "",
        "// A window with no anchor at all must still list, with null fields.",
        'await gateway.createWindow({ sessionName: session, windowName: "plain", cwd: projectRoot });',
        "",
        "const before = (await gateway.listWindows()).filter((w) => w.sessionName === session);",
        'await gateway.renameWindow(session, "wm-old", "wm-new");',
        "const after = (await gateway.listWindows()).filter((w) => w.sessionName === session);",
        "",
        "console.log(JSON.stringify({",
        '  anchoredBefore: before.find((w) => w.windowName === "wm-old") ?? null,',
        '  unanchored: before.find((w) => w.windowName === "plain") ?? null,',
        '  anchoredAfter: after.find((w) => w.windowName === "wm-new") ?? null,',
        '  oldNameGone: !after.some((w) => w.windowName === "wm-old"),',
        "}));",
        "",
      ].join("\n"),
    );

    try {
      const raw = readWithIsolatedTmux(["bun", runnerPath, projectRoot], buildEnv({}));
      const result = JSON.parse(raw) as {
        anchoredBefore: { worktreeId: string | null; role: string | null } | null;
        unanchored: { worktreeId: string | null; role: string | null } | null;
        anchoredAfter: { worktreeId: string | null; role: string | null } | null;
        oldNameGone: boolean;
      };

      // The anchor is readable back off a real tmux window.
      expect(result.anchoredBefore?.worktreeId).toBe("wt_anchor");
      expect(result.anchoredBefore?.role).toBe("main");

      // An unstamped window still lists, with null anchor fields (not dropped).
      expect(result.unanchored).not.toBeNull();
      expect(result.unanchored?.worktreeId).toBeNull();
      expect(result.unanchored?.role).toBeNull();

      // The identity survives the rename — this is what keeps a renamed branch's window findable.
      expect(result.oldNameGone).toBe(true);
      expect(result.anchoredAfter?.worktreeId).toBe("wt_anchor");
      expect(result.anchoredAfter?.role).toBe("main");
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  });
});

describe("pickTmuxLocale", () => {
  it("uses the host fallback when no locale is set", () => {
    expect(pickTmuxLocale({}, "C.UTF-8")).toBe("C.UTF-8");
  });

  it("uses the host fallback when the inherited locale is not UTF-8", () => {
    expect(pickTmuxLocale({ LANG: "C" }, "C.UTF-8")).toBe("C.UTF-8");
    expect(pickTmuxLocale({ LC_ALL: "POSIX" }, "en_US.UTF-8")).toBe("en_US.UTF-8");
  });

  it("keeps an inherited UTF-8 locale (any spelling), ignoring the fallback", () => {
    expect(pickTmuxLocale({ LANG: "en_US.UTF-8" }, "C.UTF-8")).toBe("en_US.UTF-8");
    expect(pickTmuxLocale({ LANG: "C.UTF-8" }, "en_US.UTF-8")).toBe("C.UTF-8");
    expect(pickTmuxLocale({ LANG: "en_GB.utf8" }, "C.UTF-8")).toBe("en_GB.utf8");
  });

  it("prefers LC_ALL, then LC_CTYPE, then LANG", () => {
    expect(pickTmuxLocale({ LC_ALL: "en_US.UTF-8", LANG: "C" }, "C.UTF-8")).toBe("en_US.UTF-8");
    expect(pickTmuxLocale({ LC_CTYPE: "de_DE.UTF-8", LANG: "C" }, "C.UTF-8")).toBe("de_DE.UTF-8");
  });
});

describe("chooseUtf8Locale", () => {
  it("prefers a neutral C.UTF-8 when available (macOS spelling)", () => {
    expect(chooseUtf8Locale(["C", "C.UTF-8", "en_US.UTF-8", "POSIX"])).toBe("C.UTF-8");
  });

  it("prefers C.utf8 (glibc spelling) and returns the exact listed name", () => {
    expect(chooseUtf8Locale(["C", "C.utf8", "en_US.utf8"])).toBe("C.utf8");
  });

  it("falls back to en_US.UTF-8 when C.UTF-8 is absent (older macOS)", () => {
    expect(chooseUtf8Locale(["C", "POSIX", "en_US.UTF-8", "fr_FR.UTF-8"])).toBe("en_US.UTF-8");
  });

  it("uses any UTF-8 locale when no preferred one is present", () => {
    expect(chooseUtf8Locale(["C", "de_DE.UTF-8"])).toBe("de_DE.UTF-8");
  });

  it("last-resorts to C.UTF-8 when nothing UTF-8 is listed or the list is empty", () => {
    expect(chooseUtf8Locale(["C", "POSIX"])).toBe("C.UTF-8");
    expect(chooseUtf8Locale([])).toBe("C.UTF-8");
  });
});

describe("ensureSessionLayout", () => {
  it("keeps the tmux global default at 1 while forcing the workmux window to 0-based panes", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "webmux-tmux-"));
    const configPath = join(testRoot, "tmux.conf");
    const projectRoot = join(testRoot, "repo");
    const worktreePath = join(projectRoot, "__worktrees", "feature-search");
    await mkdir(worktreePath, { recursive: true });

    await Bun.write(configPath, "set -g base-index 1\nsetw -g pane-base-index 1\n");
    const runnerPath = join(testRoot, "run-layout.ts");
    const tmuxModuleUrl = new URL("../adapters/tmux.ts", import.meta.url).href;
    const sessionServiceModuleUrl = new URL("../services/session-service.ts", import.meta.url).href;

    await Bun.write(
      runnerPath,
      [
        `import { ensureSessionLayout, planSessionLayout } from ${JSON.stringify(sessionServiceModuleUrl)};`,
        `import { buildProjectSessionName, buildWorktreeWindowName, BunTmuxGateway } from ${JSON.stringify(tmuxModuleUrl)};`,
        "",
        "function run(args: string[]): void {",
        '  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });',
        "  if (result.exitCode !== 0) {",
        "    const stderr = new TextDecoder().decode(result.stderr).trim();",
        '    throw new Error(`${args.join(" ")} failed: ${stderr || `exit ${result.exitCode}`}`);',
        "  }",
        "}",
        "",
        "function read(args: string[]): string {",
        '  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });',
        "  if (result.exitCode !== 0) {",
        "    const stderr = new TextDecoder().decode(result.stderr).trim();",
        '    throw new Error(`${args.join(" ")} failed: ${stderr || `exit ${result.exitCode}`}`);',
        "  }",
        "  return new TextDecoder().decode(result.stdout).trim();",
        "}",
        "",
        "const projectRoot = process.argv[2];",
        "const worktreePath = process.argv[3];",
        'if (!projectRoot || !worktreePath) throw new Error("expected projectRoot and worktreePath");',
        "",
        "const gateway = new BunTmuxGateway();",
        "const plan = planSessionLayout(",
        "  projectRoot,",
        '  "feature/search",',
        '  "wt_layout",',
        "  [",
        '    { id: "agent", kind: "agent", focus: true },',
        '    { id: "shell", kind: "shell", split: "right", sizePct: 25 },',
        "  ],",
        "  {",
        "    repoRoot: projectRoot,",
        "    worktreePath,",
        "    paneCommands: {",
        '      agent: "printf agent-started",',
        '      shell: "sh",',
        "    },",
        "  },",
        ");",
        "",
        "await ensureSessionLayout(gateway, plan);",
        'run(["tmux", "new-session", "-d", "-s", "unrelated", "-c", projectRoot]);',
        'run(["tmux", "new-window", "-d", "-t", "unrelated", "-n", "plain", "-c", projectRoot]);',
        "",
        "console.log(JSON.stringify({",
        '  globalPaneBaseIndex: read(["tmux", "show-options", "-g", "-w", "-v", "pane-base-index"]),',
        '  relatedPaneIndexes: read(["tmux", "list-panes", "-t", `${buildProjectSessionName(projectRoot)}:${buildWorktreeWindowName("feature/search")}`, "-F", "#{pane_index}"]).split("\\n").filter(Boolean),',
        '  unrelatedPaneIndexes: read(["tmux", "list-panes", "-t", "unrelated:plain", "-F", "#{pane_index}"]).split("\\n").filter(Boolean),',
        "}));",
        "",
      ].join("\n"),
    );

    try {
      const result = parseLayoutResult(
        readWithIsolatedTmux(
          ["bun", runnerPath, projectRoot, worktreePath],
          buildEnv({ WEBMUX_ISOLATED_TMUX_CONFIG: configPath }),
        ),
      );
      expect(result.globalPaneBaseIndex).toBe("1");
      expect(result.relatedPaneIndexes).toEqual(["0", "1"]);
      expect(result.unrelatedPaneIndexes).toEqual(["1"]);
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  });

  it("runs a batch as one tmux invocation, keeping a literal trailing semicolon and the commands after it", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "webmux-tmux-batch-"));
    const runnerPath = join(testRoot, "run-batch.ts");
    const tmuxModuleUrl = new URL("../adapters/tmux.ts", import.meta.url).href;
    await Bun.write(
      runnerPath,
      [
        `import { BunTmuxGateway } from ${JSON.stringify(tmuxModuleUrl)};`,
        "const gateway = new BunTmuxGateway();",
        'await gateway.ensureSession("batch", process.argv[2]);',
        "await gateway.batch((tmux) => {",
        '  tmux.createWindow({ sessionName: "batch", windowName: "win", cwd: process.argv[2] });',
        '  tmux.setWindowOption("batch", "win", "@semi", "echo a; echo b;");',
        '  tmux.setWindowOption("batch", "win", "@after", "ok");',
        "});",
        'const show = (option: string) => Bun.spawnSync(["tmux", "show-options", "-w", "-v", "-t", "batch:=win", option]).stdout.toString().trim();',
        'console.log(JSON.stringify([show("@semi"), show("@after")]));',
        "",
      ].join("\n"),
    );

    try {
      const output = readWithIsolatedTmux(["bun", runnerPath, testRoot]);
      expect(JSON.parse(output)).toEqual(["echo a; echo b;", "ok"]);
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  });
});

describe("isolated tmux wrapper", () => {
  it("finishes isolated tmux cleanup when another termination signal arrives", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "webmux-tmux-signal-cleanup-"));
    const childPath = join(testRoot, "slow-shutdown.sh");
    const socketName = `webmux-signal-cleanup-${process.pid}-${Date.now()}`;
    await Bun.write(
      childPath,
      [
        "#!/usr/bin/env bash",
        "trap 'sleep 0.2; exit 0' TERM",
        'tmux new-session -d -s "signal-cleanup"',
        "while true; do sleep 0.05; done",
        "",
      ].join("\n"),
    );

    const proc = Bun.spawn(["bash", isolatedTmuxScriptPath, "bash", childPath], {
      env: buildEnv({
        TMPDIR: testRoot,
        WEBMUX_ISOLATED_TMUX_SOCKET_NAME: socketName,
      }),
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      let started = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const result = Bun.spawnSync(["tmux", "-L", socketName, "has-session", "-t", "signal-cleanup"], {
          stdout: "ignore",
          stderr: "ignore",
        });
        if (result.exitCode === 0) {
          started = true;
          break;
        }
        await Bun.sleep(10);
      }
      expect(started).toBe(true);

      proc.kill("SIGTERM");
      await Bun.sleep(25);
      proc.kill("SIGTERM");
      await proc.exited;

      const hasSession = Bun.spawnSync(["tmux", "-L", socketName, "has-session", "-t", "signal-cleanup"], {
        stdout: "ignore",
        stderr: "ignore",
      });
      expect(hasSession.exitCode).not.toBe(0);

      const leftovers = (await readdir(testRoot)).filter((name) => name.startsWith("webmux-isolated-tmux."));
      expect(leftovers).toEqual([]);
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
      Bun.spawnSync(["tmux", "-L", socketName, "kill-server"], { stdout: "ignore", stderr: "ignore" });
      await rm(testRoot, { recursive: true, force: true });
    }
  });
});

describe("BunTmuxGateway", () => {
  it("keeps managed sessions alive when the user tmux config enables destroy-unattached", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "webmux-tmux-destroy-unattached-"));
    const projectRoot = join(testRoot, "repo");
    const configPath = join(testRoot, "tmux.conf");
    const runnerPath = join(testRoot, "ensure-session.ts");
    const tmuxModuleUrl = new URL("../adapters/tmux.ts", import.meta.url).href;
    await mkdir(projectRoot, { recursive: true });
    await Bun.write(configPath, "set-option -g destroy-unattached on\n");
    await Bun.write(
      runnerPath,
      [
        `import { BunTmuxGateway } from ${JSON.stringify(tmuxModuleUrl)};`,
        "",
        "function read(args: string[]): string {",
        '  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });',
        "  if (result.exitCode !== 0) {",
        "    const stderr = new TextDecoder().decode(result.stderr).trim();",
        '    throw new Error(`${args.join(" ")} failed: ${stderr || `exit ${result.exitCode}`}`);',
        "  }",
        "  return new TextDecoder().decode(result.stdout).trim();",
        "}",
        "",
        "const projectRoot = process.argv[2];",
        'if (!projectRoot) throw new Error("expected projectRoot");',
        'const sessionName = "wm-managed";',
        "const gateway = new BunTmuxGateway();",
        "await gateway.ensureServer();",
        "await gateway.ensureSession(sessionName, projectRoot);",
        "console.log(JSON.stringify({",
        '  sessions: read(["tmux", "list-sessions", "-F", "#{session_name}"]).split("\\n").filter(Boolean),',
        '  destroyUnattached: read(["tmux", "show-options", "-t", sessionName, "-v", "destroy-unattached"]),',
        "}));",
      ].join("\n"),
    );

    try {
      const result = parseManagedSessionResult(
        readWithIsolatedTmux(["bun", runnerPath, projectRoot], buildEnv({ WEBMUX_ISOLATED_TMUX_CONFIG: configPath })),
      );
      expect(result.sessions).toEqual(["wm-managed"]);
      expect(result.destroyUnattached).toBe("off");
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  });

  it("keeps launch-project .env keys out of the tmux global environment", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "webmux-tmux-env-leak-"));
    const projectRoot = join(testRoot, "repo");
    const runnerPath = join(testRoot, "ensure-session.ts");
    const tmuxModuleUrl = new URL("../adapters/tmux.ts", import.meta.url).href;
    await mkdir(projectRoot, { recursive: true });
    await Bun.write(
      runnerPath,
      [
        `import { BunTmuxGateway } from ${JSON.stringify(tmuxModuleUrl)};`,
        "",
        "function read(args: string[]): string {",
        '  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });',
        "  if (result.exitCode !== 0) {",
        "    const stderr = new TextDecoder().decode(result.stderr).trim();",
        '    throw new Error(`${args.join(" ")} failed: ${stderr || `exit ${result.exitCode}`}`);',
        "  }",
        "  return new TextDecoder().decode(result.stdout).trim();",
        "}",
        "",
        "const projectRoot = process.argv[2];",
        'if (!projectRoot) throw new Error("expected projectRoot");',
        "const gateway = new BunTmuxGateway();",
        // ensureServer + ensureSession is the path that first creates a persistent
        // server, capturing this process's env into the tmux global environment.
        "await gateway.ensureServer();",
        'await gateway.ensureSession("wm-env-leak", projectRoot);',
        'const globalEnv = read(["tmux", "show-environment", "-g"]).split("\\n");',
        "console.log(JSON.stringify({",
        '  hasLeaked: globalEnv.some((line) => line.startsWith("LEAKED_PROJECT_SECRET=")),',
        '  hasKept: globalEnv.some((line) => line.startsWith("KEPT_SHELL_VAR=")),',
        "}));",
      ].join("\n"),
    );

    try {
      const result = parseGlobalEnvResult(
        readWithIsolatedTmux(
          ["bun", runnerPath, projectRoot],
          buildEnv({
            WEBMUX_PROJECT_ENV_KEYS: "LEAKED_PROJECT_SECRET",
            LEAKED_PROJECT_SECRET: "service-role-key",
            KEPT_SHELL_VAR: "ok",
          }),
        ),
      );
      // The project .env key is stripped from the env used to spawn tmux, so the
      // server is born without it in the global environment...
      expect(result.hasLeaked).toBe(false);
      // ...while unrelated inherited vars are still passed through normally.
      expect(result.hasKept).toBe(true);
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  });

  it("scrubs launch-project .env keys left in the global env by an already-running server", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "webmux-tmux-env-scrub-"));
    const projectRoot = join(testRoot, "repo");
    const runnerPath = join(testRoot, "scrub.ts");
    const tmuxModuleUrl = new URL("../adapters/tmux.ts", import.meta.url).href;
    await mkdir(projectRoot, { recursive: true });
    await Bun.write(
      runnerPath,
      [
        `import { BunTmuxGateway } from ${JSON.stringify(tmuxModuleUrl)};`,
        "",
        "function run(args: string[], env?: Record<string, string>): void {",
        '  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe", ...(env ? { env } : {}) });',
        "  if (result.exitCode !== 0) {",
        "    const stderr = new TextDecoder().decode(result.stderr).trim();",
        '    throw new Error(`${args.join(" ")} failed: ${stderr || `exit ${result.exitCode}`}`);',
        "  }",
        "}",
        "",
        "function globalHasLeaked(): boolean {",
        '  const result = Bun.spawnSync(["tmux", "show-environment", "-g"], { stdout: "pipe", stderr: "pipe" });',
        '  return new TextDecoder().decode(result.stdout).split("\\n").some((line) => line.startsWith("LEAKED_PROJECT_SECRET="));',
        "}",
        "",
        "const projectRoot = process.argv[2];",
        'if (!projectRoot) throw new Error("expected projectRoot");',
        // Simulate a server started before the stripped-env fix: its global env
        // captured the leaked key. gateway commands never spawn with it set, so
        // only the scrub can remove it. destroy-unattached off keeps this
        // detached session (and thus the server + its global env) alive even when
        // the tmux config enables destroy-unattached.
        'run(["tmux", "new-session", "-d", "-s", "preexisting", "-c", projectRoot, ";", "set-option", "-t", "preexisting", "destroy-unattached", "off"], { ...process.env, LEAKED_PROJECT_SECRET: "service-role-key" } as Record<string, string>);',
        "const before = globalHasLeaked();",
        "const gateway = new BunTmuxGateway();",
        "await gateway.ensureServer();",
        'await gateway.ensureSession("wm-scrub", projectRoot);',
        "console.log(JSON.stringify({ before, after: globalHasLeaked() }));",
      ].join("\n"),
    );

    try {
      const output = readWithIsolatedTmux(
        ["bun", runnerPath, projectRoot],
        buildEnv({ WEBMUX_PROJECT_ENV_KEYS: "LEAKED_PROJECT_SECRET" }),
      );
      const value: unknown = JSON.parse(output);
      const { before, after } = value as { before?: unknown; after?: unknown };
      // The pre-existing server really did leak the key into the global env...
      expect(before).toBe(true);
      // ...and ensureSession's self-heal scrub removed it.
      expect(after).toBe(false);
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  });

  it("treats missing windows, sessions, and servers as already closed", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "webmux-tmux-kill-window-"));
    const projectRoot = join(testRoot, "repo");
    const runnerPath = join(testRoot, "kill-window.ts");
    const tmuxModuleUrl = new URL("../adapters/tmux.ts", import.meta.url).href;
    await mkdir(projectRoot, { recursive: true });
    await Bun.write(
      runnerPath,
      [
        `import { BunTmuxGateway } from ${JSON.stringify(tmuxModuleUrl)};`,
        "",
        "const projectRoot = process.argv[2];",
        'if (!projectRoot) throw new Error("expected projectRoot");',
        "const gateway = new BunTmuxGateway();",
        'await gateway.killWindow("wm-missing-server", "wm-testing");',
        'await gateway.ensureSession("wm-existing", projectRoot);',
        'await gateway.killWindow("wm-existing", "wm-missing-window");',
        'await gateway.killWindow("wm-missing-session", "wm-testing");',
        'console.log("ok");',
      ].join("\n"),
    );

    try {
      const result = readWithIsolatedTmux(["bun", runnerPath, projectRoot]);
      expect(result).toBe("ok");
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  });

  it("never kills or renames a window whose name only starts with the missing target", async () => {
    const testRoot = await mkdtemp(join(tmpdir(), "webmux-tmux-exact-window-"));
    const projectRoot = join(testRoot, "repo");
    const runnerPath = join(testRoot, "exact-window.ts");
    const tmuxModuleUrl = new URL("../adapters/tmux.ts", import.meta.url).href;
    await mkdir(projectRoot, { recursive: true });
    await Bun.write(
      runnerPath,
      [
        `import { BunTmuxGateway } from ${JSON.stringify(tmuxModuleUrl)};`,
        "",
        "const projectRoot = process.argv[2];",
        'if (!projectRoot) throw new Error("expected projectRoot");',
        "const gateway = new BunTmuxGateway();",
        'await gateway.ensureSession("wm-exact", projectRoot);',
        'await gateway.createWindow({ sessionName: "wm-exact", windowName: "wm-b5ui2", cwd: projectRoot });',
        'await gateway.killWindow("wm-exact", "wm-b5ui");',
        'await gateway.renameWindow("wm-exact", "wm-b5ui", "wm-renamed");',
        'console.log(JSON.stringify((await gateway.listWindows()).filter((w) => w.sessionName === "wm-exact").map((w) => w.windowName).sort()));',
      ].join("\n"),
    );

    try {
      const result = JSON.parse(readWithIsolatedTmux(["bun", runnerPath, projectRoot])) as string[];
      expect(result).toContain("wm-b5ui2");
      expect(result).not.toContain("wm-renamed");
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  });
});

/** Runs `body` as a script under its own isolated tmux server, with `gateway`, `projectRoot` and `until`
 *  (polls a check for up to 4s) in scope, and returns its parsed JSON output. */
async function runGatewayScript<T>(prefix: string, body: string[]): Promise<T> {
  const testRoot = await mkdtemp(join(tmpdir(), prefix));
  const projectRoot = join(testRoot, "repo");
  const runnerPath = join(testRoot, "runner.ts");
  const tmuxModuleUrl = new URL("../adapters/tmux.ts", import.meta.url).href;
  await mkdir(projectRoot, { recursive: true });
  await Bun.write(
    runnerPath,
    [
      `import * as tmux from ${JSON.stringify(tmuxModuleUrl)};`,
      "const projectRoot = process.argv[2];",
      'if (!projectRoot) throw new Error("expected projectRoot");',
      "const gateway = new tmux.BunTmuxGateway();",
      "async function until(check: () => Promise<boolean>): Promise<void> {",
      "  for (let i = 0; i < 200 && !(await check()); i++) await Bun.sleep(20);",
      "}",
      ...body,
    ].join("\n"),
  );
  try {
    return JSON.parse(readWithIsolatedTmux(["bun", runnerPath, projectRoot])) as T;
  } finally {
    await rm(testRoot, { recursive: true, force: true });
  }
}

describe("BunTmuxGateway async contract", () => {
  it("keeps the event loop free for every tmux command", async () => {
    // A blocking (spawnSync) implementation finishes before a 0ms timer can fire, even when
    // wrapped in an async function, so a call lands in `blocking` if it blocks the loop.
    const blocking = await runGatewayScript<string[]>("webmux-tmux-async-", [
      "async function timerFiresDuring(call: () => unknown): Promise<boolean> {",
      "  let fired = false;",
      "  setTimeout(() => { fired = true; }, 0);",
      "  const pending = call();",
      "  await pending;",
      "  return fired && pending instanceof Promise;",
      "}",
      'const s = "async-session";',
      "// Bun's first spawn in a process does one-time setup that delays the first timer.",
      "await gateway.ensureServer();",
      "const calls: Array<[string, () => unknown]> = [",
      '  ["ensureServer", () => gateway.ensureServer()],',
      '  ["ensureSession (create)", () => gateway.ensureSession(s, projectRoot)],',
      '  ["ensureSession (existing)", () => gateway.ensureSession(s, projectRoot)],',
      '  ["createWindow", () => gateway.createWindow({ sessionName: s, windowName: "w", cwd: projectRoot })],',
      '  ["splitWindow", () => gateway.splitWindow({ target: `${s}:w`, split: "right", cwd: projectRoot })],',
      '  ["setWindowOption", () => gateway.setWindowOption(s, "w", "@opt", "v")],',
      '  ["setPaneOption", () => gateway.setPaneOption(`${s}:w.0`, "@opt", "v")],',
      '  ["runCommand", () => gateway.runCommand(`${s}:w.0`, "true")],',
      '  ["selectPane", () => gateway.selectPane(`${s}:w.0`)],',
      '  ["hasWindow", () => gateway.hasWindow(s, "w")],',
      '  ["listWindows", () => gateway.listWindows()],',
      '  ["getPaneId", () => gateway.getPaneId(`${s}:w.0`)],',
      '  ["createParkedPane (new window)", () => gateway.createParkedPane({ sessionName: s, parkingWindow: "p", cwd: projectRoot, command: "sh", worktreeId: "wt" })],',
      '  ["createParkedPane (split)", () => gateway.createParkedPane({ sessionName: s, parkingWindow: "p", cwd: projectRoot, command: "sh", worktreeId: "wt" })],',
      '  ["swapPanes", () => gateway.swapPanes(`${s}:p.0`, `${s}:w.0`)],',
      '  ["killPane", () => gateway.killPane(`${s}:p.1`)],',
      '  ["listPanes", () => gateway.listPanes(`${s}:w`)],',
      '  ["splitIdlePane", () => gateway.splitIdlePane({ target: `${s}:w.0`, split: "bottom", cwd: projectRoot })],',
      '  ["runPaneCommand", () => gateway.runPaneCommand(`${s}:w.1`, { cwd: projectRoot, command: "sh", options: {}, windowOptions: {}, exitBuffer: "b" })],',
      '  ["resizePaneHeight", () => gateway.resizePaneHeight(`${s}:w.1`, 5)],',
      '  ["capturePane", () => gateway.capturePane(`${s}:w.1`, 5)],',
      '  ["batch", () => gateway.batch((b) => { b.setWindowOption(s, "w", "@a", "1"); b.setWindowOption(s, "w", "@b", "2"); })],',
      '  ["renameWindow", () => gateway.renameWindow(s, "w", "w2")],',
      '  ["killWindow", () => gateway.killWindow(s, "w2")],',
      "];",
      "const blocking: string[] = [];",
      "for (const [name, call] of calls) {",
      "  if (!(await timerFiresDuring(call))) blocking.push(name);",
      "}",
      "console.log(JSON.stringify(blocking));",
    ]);
    expect(blocking).toEqual([]);
  });

  it("lets two concurrent ensureSession calls for a new session both succeed", async () => {
    // Both would see has-session fail and both run new-session; the second fails with a duplicate.
    const result = await runGatewayScript<string[]>("webmux-tmux-race-session-", [
      "const results = await Promise.allSettled([",
      '  gateway.ensureSession("race", projectRoot),',
      '  gateway.ensureSession("race", projectRoot),',
      "]);",
      'console.log(JSON.stringify(results.map((r) => r.status === "fulfilled" ? "ok" : String(r.reason))));',
    ]);
    expect(result).toEqual(["ok", "ok"]);
  });

  it("creates one parking window when two parked panes are created at once", async () => {
    const result = await runGatewayScript<Array<{ windowName: string; paneCount: number }>>("webmux-tmux-race-park-", [
      'await gateway.ensureSession("park", projectRoot);',
      'const opts = { sessionName: "park", parkingWindow: "wm-x-tabs", cwd: projectRoot, command: "sh", worktreeId: "wt" };',
      "await Promise.all([gateway.createParkedPane(opts), gateway.createParkedPane(opts)]);",
      'const windows = (await gateway.listWindows()).filter((w) => w.windowName === "wm-x-tabs");',
      "console.log(JSON.stringify(windows.map(({ windowName, paneCount }) => ({ windowName, paneCount }))));",
    ]);
    expect(result).toEqual([{ windowName: "wm-x-tabs", paneCount: 2 }]);
  });
});

describe("BunTmuxGateway command panes", () => {
  it("saves a command pane's output and closes it once its command exits, unless the capture is cancelled", async () => {
    const result = await runGatewayScript<{
      exitedPane: unknown;
      saved: string | null;
      command: string | null;
      listed: boolean;
      windowListed: boolean;
      afterDelete: string | null;
      cancelled: { dead: boolean; exitStatus: number | null } | undefined;
      cancelledSaved: string | null;
      restarted: { dead: boolean; label: string | null } | undefined;
      restartedOutput: string;
    }>("webmux-tmux-command-pane-", [
      'await gateway.ensureSession("panes", projectRoot);',
      'await gateway.createWindow({ sessionName: "panes", windowName: "w", cwd: projectRoot });',
      'const split = () => gateway.splitIdlePane({ target: "panes:w.0", split: "right", sizePct: 35, cwd: projectRoot });',
      "const paneId = await split();",
      'const windowOptions = { "@wm_pane_cmd_web": "crash;" };',
      "const exitBuffer = `wm-exited:@0:${paneId}:web`;",
      'await gateway.runPaneCommand(paneId, { cwd: projectRoot, command: "sh -c \'echo first-run; exit 3\'", options: { "@wm_pane_id": "web" }, windowOptions, exitBuffer });',
      'await until(async () => (await gateway.readBuffer(exitBuffer)) !== null && !(await gateway.listPanes("panes:w"))?.some((pane) => pane.paneId === paneId));',
      'const exitedPane = (await gateway.listPanes("panes:w"))?.find((pane) => pane.paneId === paneId) ?? null;',
      "const saved = await gateway.readBuffer(exitBuffer);",
      'const command = await gateway.readWindowOption("panes:w", "@wm_pane_cmd_web");',
      "const listed = (await gateway.listBufferNames()).includes(exitBuffer);",
      'const windowId = (await gateway.listPanes("panes:w"))?.[0]?.windowId ?? "";',
      "const windowListed = (await gateway.listWindowIds()).includes(windowId);",
      "await gateway.deleteBuffer(exitBuffer);",
      "await gateway.deleteBuffer(exitBuffer);",
      "const afterDelete = await gateway.readBuffer(exitBuffer);",
      "const other = await split();",
      "const otherBuffer = `wm-exited:@0:${other}:api`;",
      "await gateway.runPaneCommand(other, { cwd: projectRoot, command: \"sh -c 'echo first-run; sleep 30'\", options: {}, windowOptions: {}, exitBuffer: otherBuffer });",
      'await until(async () => (await gateway.capturePane(other, 50)).includes("first-run"));',
      "await gateway.cancelExitCapture(other);",
      'const pid = (await gateway.listPanes("panes:w"))?.find((pane) => pane.paneId === other)?.pid ?? 0;',
      'process.kill(-pid, "SIGKILL");',
      'await until(async () => (await gateway.listPanes("panes:w"))?.find((pane) => pane.paneId === other)?.dead === true);',
      'const cancelled = (await gateway.listPanes("panes:w"))?.find((pane) => pane.paneId === other);',
      "const cancelledSaved = await gateway.readBuffer(otherBuffer);",
      'await gateway.runPaneCommand(other, { cwd: projectRoot, command: "sh -c \'echo second-run; sleep 30\'", options: { "@wm_pane_id": "api" }, windowOptions: {}, exitBuffer: otherBuffer });',
      'await until(async () => (await gateway.capturePane(other, 50)).includes("second-run"));',
      'const restarted = (await gateway.listPanes("panes:w"))?.find((pane) => pane.paneId === other);',
      "const restartedOutput = await gateway.capturePane(other, 50);",
      'await gateway.cancelExitCapture("%999");',
      "console.log(JSON.stringify({ exitedPane, saved, command, listed, windowListed, afterDelete, cancelled, cancelledSaved, restarted, restartedOutput }));",
    ]);

    expect(result.exitedPane).toBeNull();
    expect(result.saved).toContain("first-run");
    expect(result.saved).toContain("Pane is dead (status 3");
    expect(result.command).toBe("crash;");
    expect(result.listed).toBe(true);
    expect(result.windowListed).toBe(true);
    expect(result.afterDelete).toBeNull();
    expect(result.cancelled).toMatchObject({ dead: true });
    expect(result.cancelledSaved).toBeNull();
    expect(result.restarted).toMatchObject({ dead: false, label: "api" });
    expect(result.restartedOutput).toContain("second-run");
    expect(result.restartedOutput).not.toContain("first-run");
  });

  it("terminates every process of a command pane's group, children included", async () => {
    const processModuleUrl = new URL("../lib/process.ts", import.meta.url).href;
    const result = await runGatewayScript<{ before: number; stopped: boolean; after: number }>(
      "webmux-tmux-pane-group-",
      [
        `const { terminateProcessGroup } = await import(${JSON.stringify(processModuleUrl)});`,
        "const countGroup = (pgid: number): number =>",
        '  Bun.spawnSync(["pgrep", "-g", String(pgid)]).stdout.toString().split("\\n").filter((line) => line.trim()).length;',
        'await gateway.ensureSession("group", projectRoot);',
        'await gateway.createWindow({ sessionName: "group", windowName: "w", cwd: projectRoot });',
        'const paneId = await gateway.splitIdlePane({ target: "group:w.0", split: "right", cwd: projectRoot });',
        'await gateway.runPaneCommand(paneId, { cwd: projectRoot, command: "sh -c \'sleep 1000 & sleep 1000\'", options: {}, windowOptions: {}, exitBuffer: "b" });',
        'const pane = (await gateway.listPanes("group:w"))?.find((candidate) => candidate.paneId === paneId);',
        'if (!pane) throw new Error("pane not found");',
        "await until(async () => countGroup(pane.pid) >= 3);",
        "const before = countGroup(pane.pid);",
        "const stopped = await terminateProcessGroup(pane.pid);",
        "const after = countGroup(pane.pid);",
        "await gateway.killPane(paneId);",
        "console.log(JSON.stringify({ before, stopped, after }));",
      ],
    );

    expect(result.before).toBeGreaterThanOrEqual(3);
    expect(result.stopped).toBe(true);
    expect(result.after).toBe(0);
  });
});
