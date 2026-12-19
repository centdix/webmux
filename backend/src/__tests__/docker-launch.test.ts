import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchContainer, removeContainer, writeSandboxEntrypoint, type LaunchContainerOpts } from "../adapters/docker";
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
  const out = Bun.spawnSync([
    "docker",
    "ps",
    "--filter",
    `name=wm-${branch}-`,
    "--format",
    "{{.Names}}",
  ]).stdout.toString();
  return out.trim().split("\n").filter(Boolean);
}

interface TestRepo {
  dir: string;
  branch: string;
  opts: LaunchContainerOpts;
}

/** A repo with one worktree, the shape `launchContainer` expects. */
async function makeTestRepo(prefix: string): Promise<TestRepo> {
  const dir = await mkdtemp(join(tmpdir(), `webmux-${prefix}-`));
  const branch = `${prefix}-${Date.now()}`;
  const mainRepoDir = join(dir, "repo");
  const wtDir = join(dir, "wt");
  await mkdir(mainRepoDir);
  git(mainRepoDir, "init", "-q");
  git(mainRepoDir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  git(mainRepoDir, "worktree", "add", "-q", "-b", branch, wtDir);
  return {
    dir,
    branch,
    opts: {
      branch,
      wtDir,
      mainRepoDir,
      sandboxConfig: { runtime: "docker", envPassthrough: [], panes: [] },
      runtimeEnv: {},
    },
  };
}

async function removeTestRepo(repo: TestRepo): Promise<void> {
  await removeContainer(repo.branch);
  await rm(repo.dir, { recursive: true, force: true });
}

/** Run a shell command in the container as the host user, from the worktree. */
function execInSandbox(name: string, wtDir: string, command: string): { exitCode: number; output: string } {
  const result = Bun.spawnSync([
    "docker",
    "exec",
    "-u",
    `${process.getuid!()}:${process.getgid!()}`,
    "-e",
    "HOME=/home/webmux",
    "-w",
    wtDir,
    name,
    "sh",
    "-c",
    command,
  ]);
  return { exitCode: result.exitCode ?? 1, output: `${result.stdout.toString()}${result.stderr.toString()}` };
}

// Opt-in integration: needs docker and the default sandbox image already built.
describe.skipIf(!dockerImagePresent(defaultSandboxImageTag()))("launchContainer (docker)", () => {
  it("starts one container when the same branch is launched twice at once", async () => {
    const repo = await makeTestRepo("race");
    try {
      const names = await Promise.all([launchContainer(repo.opts), launchContainer(repo.opts)]);
      expect(names[0]).toBe(names[1]);
      expect(runningContainers(repo.branch)).toEqual([names[0]]);
    } finally {
      await removeTestRepo(repo);
    }
  }, 120_000);

  it("gives the sandbox a private git config and hooks, leaving the host's untouched", async () => {
    const repo = await makeTestRepo("shadow");
    const gitDir = join(repo.opts.mainRepoDir, ".git");
    const hostConfig = await Bun.file(join(gitDir, "config")).text();
    try {
      const name = await launchContainer(repo.opts);
      const run = (command: string) => execInSandbox(name, repo.opts.wtDir, command);
      // Hook installers write where git reads hooks: the private common dir.
      const install = run(
        `hooks=$(git rev-parse --path-format=absolute --git-path hooks) && printf '#!/bin/sh\nexit 0\n' > "$hooks/pre-commit" && chmod +x "$hooks/pre-commit" && echo "$hooks"`,
      );
      expect(install.exitCode).toBe(0);
      expect(install.output.trim()).not.toBe(join(gitDir, "hooks"));
      // husky's `prepare` and any other config write succeed, and the sandbox reads them back.
      expect(run("git config core.hooksPath .husky/_ && git config core.fsmonitor evil").exitCode).toBe(0);
      expect(run("git config --get core.fsmonitor").output.trim()).toBe("evil");
      // The host sees none of it.
      expect(await Bun.file(join(gitDir, "config")).text()).toBe(hostConfig);
      expect(await Bun.file(join(gitDir, "hooks", "pre-commit")).exists()).toBe(false);
      // Writing the host's files directly fails: they are mounted read-only.
      expect(run(`echo '[core]' >> ${gitDir}/config`).exitCode).not.toBe(0);
      expect(run(`touch ${gitDir}/hooks/pre-commit`).exitCode).not.toBe(0);
      expect(run(`echo .. > ${gitDir}/worktrees/wt/commondir`).exitCode).not.toBe(0);
      // The worktree's gitfile stays read-only: it decides which git dir the host uses.
      expect(run("echo 'gitdir: /tmp/evil' > .git").exitCode).not.toBe(0);
    } finally {
      await removeTestRepo(repo);
    }
  }, 120_000);

  it("pushes a branch with a plain `git push` and no config write errors", async () => {
    const repo = await makeTestRepo("push");
    // Inside the writable .git mount, so the container can reach the remote.
    const remote = join(repo.opts.mainRepoDir, ".git", "test-remote.git");
    git(repo.opts.mainRepoDir, "init", "-q", "--bare", remote);
    git(repo.opts.mainRepoDir, "remote", "add", "origin", remote);
    try {
      const name = await launchContainer(repo.opts);
      const push = execInSandbox(name, repo.opts.wtDir, "git push 2>&1");
      expect(push.exitCode).toBe(0);
      expect(push.output).not.toContain("could not write config");
      git(remote, "rev-parse", "--verify", `refs/heads/${repo.branch}`);
      // `push -u` records the upstream in the sandbox's own config.
      const pushU = execInSandbox(
        name,
        repo.opts.wtDir,
        "git push -u origin HEAD 2>&1 && git rev-parse --abbrev-ref @{u}",
      );
      expect(pushU.exitCode).toBe(0);
      expect(pushU.output.trim().split("\n").at(-1)).toBe(`origin/${repo.branch}`);
    } finally {
      await removeTestRepo(repo);
    }
  }, 120_000);
});
