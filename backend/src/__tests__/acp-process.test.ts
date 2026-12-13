import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AcpAdapterRegistry,
  buildAcpAdapterEnv,
  checkAcpAdapterReady,
  compareVersions,
  findDescendantGroups,
  parseCliVersion,
  resolveAdapterEntry,
  resolveAgentCli,
} from "../adapters/acp-process";
import { AGENT_ADAPTERS } from "../agents";
import { isProcessAlive } from "../lib/process";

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

describe("checkAcpAdapterReady", () => {
  const claude = AGENT_ADAPTERS.claude;

  it("is null when the adapter package resolves and the CLI needs no floor", async () => {
    if (!claude.acp) throw new Error("claude has no ACP spec");
    expect(await checkAcpAdapterReady("sh", { ...claude.acp, minCliVersion: null })).toBeNull();
  });

  it("says the adapter is not installed when its package cannot be resolved (a bundle without node_modules)", async () => {
    if (!claude.acp) throw new Error("claude has no ACP spec");
    expect(await checkAcpAdapterReady("sh", { ...claude.acp, adapterPackage: "@webmux/no-such-adapter" })).toBe(
      "ACP adapter @webmux/no-such-adapter is not installed",
    );
  });

  it("says the CLI is missing when it is not on the PATH", async () => {
    if (!claude.acp) throw new Error("claude has no ACP spec");
    expect(await checkAcpAdapterReady("webmux-no-such-cli", claude.acp)).toBe(
      "webmux-no-such-cli is not installed (not found on PATH)",
    );
  });
});

describe("adapters", () => {
  it("resolves each ACP adapter from the backend's node_modules", async () => {
    for (const adapter of Object.values(AGENT_ADAPTERS)) {
      if (!adapter.acp) continue;
      const entry = resolveAdapterEntry(adapter.acp);
      expect(entry.ok).toBe(true);
      expect(entry.ok && (await Bun.file(entry.data).exists())).toBe(true);
    }
  });

  it("asks the claude adapter for summarized thinking, unless the server or worktree env overrides it", () => {
    const spec = AGENT_ADAPTERS.claude.acp;
    if (!spec) throw new Error("claude has no ACP spec");
    expect(buildAcpAdapterEnv(spec, { PATH: "/bin" }, {}, "/usr/bin/claude")).toEqual({
      CLAUDE_CODE_THINKING_DISPLAY: "summarized",
      PATH: "/bin",
      CLAUDE_CODE_EXECUTABLE: "/usr/bin/claude",
    });
    expect(
      buildAcpAdapterEnv(spec, {}, { CLAUDE_CODE_THINKING_DISPLAY: "omitted" }, "/usr/bin/claude")
        .CLAUDE_CODE_THINKING_DISPLAY,
    ).toBe("omitted");
  });

  it("only claude and codex chat over ACP", () => {
    expect(
      Object.values(AGENT_ADAPTERS)
        .filter((adapter) => adapter.acp)
        .map((adapter) => adapter.id),
    ).toEqual(["claude", "codex"]);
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
    const unrelatedPid = spawnDetached(["sleep", "30"]);
    const deadServer = await deadPid();
    await Bun.sleep(100);
    await Bun.write(
      pidFile,
      JSON.stringify([
        { pid: adapterPid, serverPid: deadServer, worktreeId: "a", startedAt: "x" },
        { pid: unrelatedPid, serverPid: deadServer, worktreeId: "b", startedAt: "x" },
        { pid: 999_999, serverPid: process.pid, worktreeId: "mine", startedAt: "x" },
      ]),
    );

    const registry = new AcpAdapterRegistry(pidFile);
    expect(await registry.cleanupLeftovers()).toBe(1);
    expect(isProcessAlive(adapterPid)).toBe(false);
    // A pid that no longer belongs to an adapter (reused) is never signalled.
    expect(isProcessAlive(unrelatedPid)).toBe(true);
    // Entries of a live server (this one) are kept.
    expect(await Bun.file(pidFile).json()).toEqual([
      { pid: 999_999, serverPid: process.pid, worktreeId: "mine", startedAt: "x" },
    ]);
  });

  it("records and forgets adapter pids", async () => {
    dir = await mkdtemp(join(tmpdir(), "webmux-acp-"));
    const pidFile = join(dir, "acp", "adapters-2.json");
    const registry = new AcpAdapterRegistry(pidFile);
    await registry.record(4242, "wt");
    expect(await Bun.file(pidFile).json()).toMatchObject([{ pid: 4242, serverPid: process.pid, worktreeId: "wt" }]);
    await registry.forget(4242);
    expect(await Bun.file(pidFile).json()).toEqual([]);
  });
});
