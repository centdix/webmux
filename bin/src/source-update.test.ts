import { describe, expect, it } from "bun:test";
import { updateFromSource, type SourceUpdateRunner } from "./source-update.ts";

function makeRunner(
  opts: {
    gitCheckout?: boolean;
    status?: string;
    statusExit?: number;
    failOn?: string;
    failCode?: number;
    bunVersion?: string;
    minBun?: string;
  } = {},
) {
  const runs: string[] = [];
  const logs: string[] = [];
  const runner: SourceUpdateRunner = {
    capture: (cmd) =>
      cmd[0] === "bun"
        ? { exitCode: 0, stdout: `${opts.bunVersion ?? "1.4.5"}\n` }
        : { exitCode: opts.statusExit ?? 0, stdout: opts.status ?? "" },
    run: async (cmd) => {
      const line = cmd.join(" ");
      runs.push(line);
      return line === opts.failOn ? (opts.failCode ?? 1) : 0;
    },
    isGitCheckout: () => opts.gitCheckout ?? true,
    minBunVersion: () => opts.minBun ?? "1.4.5",
    log: (message) => logs.push(message),
  };
  return { runner, runs, logs };
}

describe("updateFromSource", () => {
  it("pulls, installs and builds a clean checkout", async () => {
    const { runner, runs } = makeRunner();
    expect(await updateFromSource("/src/webmux", runner)).toBe(0);
    expect(runs).toEqual(["git pull --ff-only", "bun install", "bun run build"]);
  });

  it("upgrades Bun after pulling when it is older than the required version", async () => {
    const { runner, runs, logs } = makeRunner({ bunVersion: "1.3.14", minBun: "1.4.5" });
    expect(await updateFromSource("/src/webmux", runner)).toBe(0);
    expect(runs).toEqual(["git pull --ff-only", "bun upgrade", "bun install", "bun run build"]);
    expect(logs).toContain("Bun 1.3.14 is older than 1.4.5; upgrading Bun...");
  });

  it("stops when the Bun upgrade fails", async () => {
    const { runner, runs } = makeRunner({ bunVersion: "1.3.14", failOn: "bun upgrade", failCode: 2 });
    expect(await updateFromSource("/src/webmux", runner)).toBe(2);
    expect(runs).toEqual(["git pull --ff-only", "bun upgrade"]);
  });

  it("refuses a directory that is not a git checkout", async () => {
    const { runner, runs, logs } = makeRunner({ gitCheckout: false });
    expect(await updateFromSource("/src/webmux", runner)).toBe(1);
    expect(runs).toEqual([]);
    expect(logs[0]).toContain("not a git checkout");
  });

  it("refuses a checkout with uncommitted changes", async () => {
    const { runner, runs, logs } = makeRunner({ status: " M README.md\n" });
    expect(await updateFromSource("/src/webmux", runner)).toBe(1);
    expect(runs).toEqual([]);
    expect(logs[0]).toContain("uncommitted changes");
  });

  it("returns git status's exit code when it fails", async () => {
    const { runner, runs } = makeRunner({ statusExit: 128 });
    expect(await updateFromSource("/src/webmux", runner)).toBe(128);
    expect(runs).toEqual([]);
  });

  it("stops at the first failing step with its exit code", async () => {
    const { runner, runs } = makeRunner({ failOn: "git pull --ff-only", failCode: 128 });
    expect(await updateFromSource("/src/webmux", runner)).toBe(128);
    expect(runs).toEqual(["git pull --ff-only"]);
  });
});
