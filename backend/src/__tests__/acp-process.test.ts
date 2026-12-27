import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  AcpAdapterRegistry,
  type AcpAdapterLaunchInput,
  buildAcpAdapterEnv,
  buildAcpLaunchEnv,
  checkAcpAdapterReady,
  compareVersions,
  findDescendantGroups,
  parseCliVersion,
  resolveAcpCommand,
  resolveAdapterEntry,
  resolveAgentCli,
} from "../adapters/acp-process";
import { AGENT_ADAPTERS } from "../agents";
import type { AgentAcpSpec } from "../agents/types";
import { isProcessAlive } from "../lib/process";
import { CLI_ACP_SPEC } from "./acp-spec-double";

describe("CLI version check", () => {
  it("reads the version out of each CLI's --version output", () => {
    expect(parseCliVersion("2.1.346 (Claude Code)\n")).toBe("2.1.346");
    expect(parseCliVersion("codex-cli 0.145.0\n")).toBe("0.145.0");
    expect(parseCliVersion("unknown")).toBeNull();
  });

  it("compares versions numerically", () => {
    expect(compareVersions("2.1.346", "2.1.328")).toBe(1);
    expect(compareVersions("2.1.99", "2.1.328")).toBe(-1);
    expect(compareVersions("2.1.328", "2.1.328")).toBe(0);
  });

  it("gives up on a CLI whose --version hangs instead of stalling the caller", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-hung-cli-"));
    try {
      const cli = join(dir, "hung-cli");
      await writeFile(cli, "#!/bin/sh\nexec sleep 600\n");
      await chmod(cli, 0o755);
      const startedAt = Date.now();
      expect(await resolveAgentCli(cli, "1.0.0", 200)).toEqual({
        ok: false,
        error: `Could not read the ${cli} version (${cli} --version)`,
      });
      expect(Date.now() - startedAt).toBeLessThan(5000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Volta shims", () => {
  async function withVoltaBin(voltaScript: string, run: (shim: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "webmux-volta-"));
    try {
      await writeFile(join(dir, "volta-shim"), "#!/bin/sh\nexit 1\n");
      await writeFile(join(dir, "volta"), voltaScript);
      await chmod(join(dir, "volta-shim"), 0o755);
      await chmod(join(dir, "volta"), 0o755);
      await symlink(join(dir, "volta-shim"), join(dir, "pi"));
      await run(join(dir, "pi"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("resolves a Volta shim to the binary volta runs from the home dir, not a project's pinned one", async () => {
    await withVoltaBin('#!/bin/sh\n[ "$1" = which ] && echo "$PWD/global/$2"\n', async (shim) => {
      expect(await resolveAgentCli(shim, null)).toEqual({ ok: true, data: join(homedir(), "global", "pi") });
    });
  });

  it("fails when volta cannot resolve the shim", async () => {
    await withVoltaBin("#!/bin/sh\nexit 1\n", async (shim) => {
      const volta = join(shim, "..", "volta");
      expect(await resolveAgentCli(shim, null)).toEqual({
        ok: false,
        error: `Could not resolve the Volta shim ${shim} (${volta} which pi)`,
      });
    });
  });
});

describe("checkAcpAdapterReady", () => {
  const claude = AGENT_ADAPTERS.claude;

  it("is null when the adapter package resolves and the CLI needs no floor", async () => {
    if (!claude.acp) throw new Error("claude has no ACP spec");
    expect(await checkAcpAdapterReady("sh", { ...claude.acp, minCliVersion: null })).toBeNull();
  });

  it("says the adapter is not installed when its package cannot be resolved (a bundle without node_modules)", async () => {
    if (!claude.acp) throw new Error("claude has no ACP spec");
    const launch = { ...claude.acp.launch, adapterPackage: "@webmux/no-such-adapter" };
    expect(await checkAcpAdapterReady("sh", { ...claude.acp, launch })).toBe(
      "ACP adapter @webmux/no-such-adapter is not installed",
    );
  });

  it("says the CLI is missing when it is not on the PATH", async () => {
    if (!claude.acp) throw new Error("claude has no ACP spec");
    expect(await checkAcpAdapterReady("webmux-no-such-cli", claude.acp)).toBe(
      "webmux-no-such-cli is not installed (not found on PATH)",
    );
  });

  it("only needs the CLI for an agent that serves ACP itself", async () => {
    expect(await checkAcpAdapterReady("sh", CLI_ACP_SPEC)).toBeNull();
    expect(await checkAcpAdapterReady("webmux-no-such-cli", CLI_ACP_SPEC)).toBe(
      "webmux-no-such-cli is not installed (not found on PATH)",
    );
  });
});

describe("resolveAcpCommand", () => {
  it("runs a package adapter's entry with the server's runtime, without the worktree's .env", async () => {
    const spec = AGENT_ADAPTERS.claude.acp;
    if (spec?.launch.kind !== "package") throw new Error("claude has no ACP package");
    const entry = resolveAdapterEntry(spec.launch);
    if (!entry.ok) throw new Error(entry.error);
    const command = resolveAcpCommand(spec, "/bin/claude");
    if (!command.ok) throw new Error(command.error);
    expect(command.data.marker).toBe(entry.data);
    expect(command.data.argv.at(-1)).toBe(entry.data);

    const worktree = await mkdtemp(join(tmpdir(), "webmux-adapter-env-"));
    try {
      await writeFile(join(worktree, ".env"), "WEBMUX_TEST_PROJECT_KEY=from-dotenv\n");
      const script = join(worktree, "print-key.js");
      await writeFile(script, 'console.log(process.env.WEBMUX_TEST_PROJECT_KEY ?? "unset");');
      const proc = Bun.spawnSync([...command.data.argv.slice(0, -1), script], { cwd: worktree });
      expect(proc.stdout.toString().trim()).toBe("unset");
    } finally {
      await rm(worktree, { recursive: true, force: true });
    }
  });

  it("runs an agent that serves ACP itself as its CLI, marked by the whole command", () => {
    expect(resolveAcpCommand(CLI_ACP_SPEC, "/usr/bin/opencode")).toEqual({
      ok: true,
      data: { argv: ["/usr/bin/opencode", "acp"], marker: "/usr/bin/opencode acp" },
    });
  });
});

describe("buildAcpLaunchEnv", () => {
  let dir = "";
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  function launchInput(spec: AgentAcpSpec, gitDir: string): AcpAdapterLaunchInput {
    return {
      worktreeId: "wt",
      agentBinary: "agent",
      spec,
      cwd: "/repo/wt",
      gitDir,
      env: { WEBMUX_WORKTREE_ID: "wt" },
      systemPrompt: "webmux rules",
      yolo: true,
      configChoices: [],
    };
  }

  it("points a package adapter at the CLI and keeps the system prompt for session/new", async () => {
    const spec = AGENT_ADAPTERS.claude.acp;
    if (!spec) throw new Error("claude has no ACP spec");
    expect(await buildAcpLaunchEnv(launchInput(spec, "/repo/.git/worktrees/wt"), "/bin/claude")).toEqual({
      WEBMUX_WORKTREE_ID: "wt",
      CLAUDE_CODE_EXECUTABLE: "/bin/claude",
    });
  });

  it("gives the agent's launchEnv the system prompt as a file", async () => {
    dir = await mkdtemp(join(tmpdir(), "webmux-acp-env-"));
    const calls: unknown[] = [];
    const spec: AgentAcpSpec = {
      ...CLI_ACP_SPEC,
      systemPrompt: "launchEnv",
      launchEnv: async (input) => {
        calls.push(input);
        return { AGENT_PROMPT: input.systemPromptPath ?? "" };
      },
    };
    const env = await buildAcpLaunchEnv(launchInput(spec, dir), "/usr/bin/opencode");
    const webmuxDir = join(dir, "webmux");
    const systemPromptPath = join(webmuxDir, "acp-system-prompt.md");
    expect(env).toEqual({ WEBMUX_WORKTREE_ID: "wt", AGENT_PROMPT: systemPromptPath });
    expect(calls).toMatchObject([
      { systemPromptPath, yolo: true, cliPath: "/usr/bin/opencode", webmuxDir, configChoices: [] },
    ]);
    expect(await Bun.file(systemPromptPath).text()).toBe("webmux rules");
  });
});

describe("codex ACP spec", () => {
  const spec = AGENT_ADAPTERS.codex.acp;
  if (!spec) throw new Error("codex has no ACP spec");
  const codexConfig = async (
    configChoices: AcpAdapterLaunchInput["configChoices"],
    env: Record<string, string> = {},
  ): Promise<unknown> => {
    const launchEnv = await buildAcpLaunchEnv(
      {
        worktreeId: "wt",
        agentBinary: "codex",
        spec,
        cwd: "/repo/wt",
        gitDir: "/repo/.git/worktrees/wt",
        env,
        systemPrompt: "",
        yolo: false,
        configChoices,
      },
      "/bin/codex",
    );
    return launchEnv.CODEX_CONFIG === undefined ? null : JSON.parse(launchEnv.CODEX_CONFIG);
  };

  it("starts Codex on the model chosen in the chat, so it does not resume the thread on the default one", async () => {
    expect(
      await codexConfig([
        { configId: "reasoning_effort", value: "high" },
        { configId: "model", value: "gpt-6.3-astra" },
      ]),
    ).toEqual({ model: "gpt-6.3-astra" });
  });

  it("keeps the CODEX_CONFIG the worktree already has", async () => {
    const env = { CODEX_CONFIG: JSON.stringify({ model: "gpt-6.2-sol", model_verbosity: "low" }) };
    expect(await codexConfig([{ configId: "model", value: "gpt-6.3-astra" }], env)).toEqual({
      model: "gpt-6.3-astra",
      model_verbosity: "low",
    });
    expect(await codexConfig([{ configId: "mode", value: "agent" }], env)).toEqual({
      model: "gpt-6.2-sol",
      model_verbosity: "low",
    });
  });

  it("leaves Codex's config alone when no model was chosen", async () => {
    expect(await codexConfig([])).toBeNull();
  });
});

describe("opencode ACP spec", () => {
  const spec = AGENT_ADAPTERS.opencode.acp;
  if (!spec?.launchEnv) throw new Error("opencode has no ACP launchEnv");
  const { launchEnv } = spec;
  const env = (systemPromptPath: string | null, yolo: boolean): Promise<Record<string, string>> =>
    launchEnv({
      systemPromptPath,
      yolo,
      cliPath: "/bin/opencode",
      webmuxDir: "/repo/.git/webmux",
      configChoices: [],
      env: {},
    });

  it("runs `opencode acp` itself and takes the system prompt through the launch env", () => {
    expect(spec.launch).toEqual({ kind: "cli", args: ["acp"] });
    expect(spec.systemPrompt).toBe("launchEnv");
    expect(spec.yoloMode).toBeNull();
  });

  it("points the config at the system prompt file, allowing every permission only in yolo", async () => {
    expect(await env("/wt/prompt.md", false)).toEqual({
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: ["/wt/prompt.md"] }),
    });
    expect(await env("/wt/prompt.md", true)).toEqual({
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: ["/wt/prompt.md"], permission: "allow" }),
    });
  });

  it("leaves the user's config alone without a prompt or yolo", async () => {
    expect(await env(null, true)).toEqual({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: "allow" }) });
    expect(await env(null, false)).toEqual({});
  });
});

describe("adapters", () => {
  it("resolves each ACP adapter from the backend's node_modules", async () => {
    for (const adapter of Object.values(AGENT_ADAPTERS)) {
      if (adapter.acp?.launch.kind !== "package") continue;
      const entry = resolveAdapterEntry(adapter.acp.launch);
      expect(entry.ok).toBe(true);
      expect(entry.ok && (await Bun.file(entry.data).exists())).toBe(true);
    }
  });

  it("asks the claude adapter for summarized thinking, unless the server or worktree env overrides it", () => {
    const spec = AGENT_ADAPTERS.claude.acp;
    if (!spec) throw new Error("claude has no ACP spec");
    expect(buildAcpAdapterEnv(spec, { PATH: "/bin" }, { CLAUDE_CODE_EXECUTABLE: "/usr/bin/claude" })).toEqual({
      CLAUDE_CODE_THINKING_DISPLAY: "summarized",
      PATH: "/bin",
      CLAUDE_CODE_EXECUTABLE: "/usr/bin/claude",
    });
    expect(buildAcpAdapterEnv(spec, {}, { CLAUDE_CODE_THINKING_DISPLAY: "omitted" }).CLAUDE_CODE_THINKING_DISPLAY).toBe(
      "omitted",
    );
  });

  it("only claude, codex, opencode and pi chat over ACP", () => {
    expect(
      Object.values(AGENT_ADAPTERS)
        .filter((adapter) => adapter.acp)
        .map((adapter) => adapter.id),
    ).toEqual(["claude", "codex", "opencode", "pi"]);
  });
});

describe("findDescendantGroups", () => {
  it("finds groups started by the adapter's descendants outside its own group", () => {
    const rows = [
      { pid: 100, ppid: 1, pgid: 100, args: "bun claude-agent-acp" },
      { pid: 101, ppid: 100, pgid: 100, args: "claude" },
      { pid: 102, ppid: 101, pgid: 102, args: "codex-code-mode" },
      { pid: 103, ppid: 102, pgid: 102, args: "helper child" },
      { pid: 200, ppid: 1, pgid: 200, args: "tmux" },
    ];
    expect(findDescendantGroups(rows, 100)).toEqual([102]);
  });
});

describe("AcpAdapterRegistry", () => {
  let dir = "";
  const spawned: number[] = [];

  afterEach(async () => {
    for (const pid of spawned) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    spawned.length = 0;
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  function spawnDetached(args: string[]): number {
    const proc = Bun.spawn(args, { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    spawned.push(proc.pid);
    return proc.pid;
  }

  async function deadPid(): Promise<number> {
    const proc = Bun.spawn(["true"]);
    await proc.exited;
    return proc.pid;
  }

  it("kills adapters a dead server left behind, and only real adapter groups", async () => {
    dir = await mkdtemp(join(tmpdir(), "webmux-acp-"));
    const pidFile = join(dir, "adapters-1.json");
    const adapterPid = spawnDetached([
      process.execPath,
      "-e",
      "setInterval(() => {}, 1000)",
      "@agentclientprotocol/fake",
    ]);
    const cliAdapterPid = spawnDetached([process.execPath, "-e", "setInterval(() => {}, 1000)", "fake-agent", "acp"]);
    const unrelatedPid = spawnDetached(["sleep", "30"]);
    const deadServer = await deadPid();
    await Bun.sleep(100);
    const mine = { pid: 999_999, serverPid: process.pid, worktreeId: "mine", startedAt: "x", marker: "m" };
    await Bun.write(
      pidFile,
      JSON.stringify([
        // Written before markers were recorded.
        { pid: adapterPid, serverPid: deadServer, worktreeId: "a", startedAt: "x" },
        { pid: cliAdapterPid, serverPid: deadServer, worktreeId: "c", startedAt: "x", marker: "fake-agent acp" },
        { pid: unrelatedPid, serverPid: deadServer, worktreeId: "b", startedAt: "x", marker: "fake-agent acp" },
        mine,
      ]),
    );

    const registry = new AcpAdapterRegistry(pidFile);
    expect(await registry.cleanupLeftovers()).toBe(2);
    expect(isProcessAlive(adapterPid)).toBe(false);
    expect(isProcessAlive(cliAdapterPid)).toBe(false);
    // A pid that no longer belongs to an adapter (reused) is never signalled.
    expect(isProcessAlive(unrelatedPid)).toBe(true);
    // Entries of a live server (this one) are kept.
    expect(await Bun.file(pidFile).json()).toEqual([mine]);
  });

  it("records and forgets adapter pids", async () => {
    dir = await mkdtemp(join(tmpdir(), "webmux-acp-"));
    const pidFile = join(dir, "acp", "adapters-2.json");
    const registry = new AcpAdapterRegistry(pidFile);
    await registry.record(4242, "wt", "/bin/agent acp");
    expect(await Bun.file(pidFile).json()).toMatchObject([
      { pid: 4242, serverPid: process.pid, worktreeId: "wt", marker: "/bin/agent acp" },
    ]);
    await registry.forget(4242);
    expect(await Bun.file(pidFile).json()).toEqual([]);
  });
});
