import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchContainer, removeContainer, writeSandboxEntrypoint } from "../adapters/docker";
import { defaultSandboxImageTag } from "../adapters/sandbox-image";

/** Point webmux's runtime state dir at a fresh temp scope for each test. */
let restoreEnv: () => void = () => {};
beforeEach(() => {
  const saved = { isolated: Bun.env.WEBMUX_DEV_ISOLATED, scope: Bun.env.WEBMUX_DEV_STATE_SCOPE };
  Bun.env.WEBMUX_DEV_ISOLATED = "1";
  Bun.env.WEBMUX_DEV_STATE_SCOPE = `/webmux-launch-races-${crypto.randomUUID()}`;
  restoreEnv = () => {
    if (saved.isolated === undefined) delete Bun.env.WEBMUX_DEV_ISOLATED;
    else Bun.env.WEBMUX_DEV_ISOLATED = saved.isolated;
    if (saved.scope === undefined) delete Bun.env.WEBMUX_DEV_STATE_SCOPE;
    else Bun.env.WEBMUX_DEV_STATE_SCOPE = saved.scope;
  };
});
afterEach(() => restoreEnv());

describe("writeSandboxEntrypoint", () => {
  it("survives concurrent writes from one process", async () => {
    const paths = await Promise.all([writeSandboxEntrypoint(), writeSandboxEntrypoint(), writeSandboxEntrypoint()]);
    expect(new Set(paths).size).toBe(1);
    expect(await Bun.file(paths[0]!).exists()).toBe(true);
  });
});

function dockerImagePresent(image: string): boolean {
  try {
    return Bun.spawnSync(["docker", "image", "inspect", image], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
}

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
}

function runningContainers(branch: string): string[] {
  const out = Bun.spawnSync(["docker", "ps", "--filter", `name=wm-${branch}-`, "--format", "{{.Names}}"]).stdout.toString();
  return out.trim().split("\n").filter(Boolean);
}

// Opt-in integration: needs docker and the default sandbox image already built.
describe.skipIf(!dockerImagePresent(defaultSandboxImageTag()))("launchContainer concurrency", () => {
  it("starts one container when the same branch is launched twice at once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-launch-race-"));
    const branch = `race-${Date.now()}`;
    const mainRepoDir = join(dir, "repo");
    const wtDir = join(dir, "wt");
    try {
      Bun.spawnSync(["mkdir", "-p", mainRepoDir]);
      git(mainRepoDir, "init", "-q");
      git(mainRepoDir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
      git(mainRepoDir, "worktree", "add", "-q", "-b", branch, wtDir);
      const opts = {
        branch,
        wtDir,
        mainRepoDir,
        sandboxConfig: { runtime: "docker" as const, envPassthrough: [], panes: [] },
        runtimeEnv: {},
      };
      const names = await Promise.all([launchContainer(opts), launchContainer(opts)]);
      expect(names[0]).toBe(names[1]);
      expect(runningContainers(branch)).toEqual([names[0]]);
    } finally {
      await removeContainer(branch);
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
