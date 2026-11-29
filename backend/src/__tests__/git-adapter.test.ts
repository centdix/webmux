import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BunGitGateway,
  filterLiveWorktreeEntries,
  listGitWorktrees,
  listLocalGitBranches,
  parseGitWorktreePorcelain,
  readGitWorktreeStatus,
  removeGitWorktree,
  resolveWorktreeGitDir,
  resolveWorktreeRoot,
  worktreeEntryPathExists,
} from "../adapters/git";

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/");
}

function run(args: string[], cwd: string): void {
  const result = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    const stderr = new TextDecoder().decode(result.stderr).trim();
    throw new Error(`${args.join(" ")} failed: ${stderr || `exit ${result.exitCode}`}`);
  }
}

function read(args: string[], cwd: string): string {
  const result = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    const stderr = new TextDecoder().decode(result.stderr).trim();
    throw new Error(`${args.join(" ")} failed: ${stderr || `exit ${result.exitCode}`}`);
  }

  return new TextDecoder().decode(result.stdout).trim();
}

describe("parseGitWorktreePorcelain", () => {
  it("parses branch and detached entries", () => {
    const output = [
      "worktree /repo",
      "HEAD abc123",
      "branch refs/heads/main",
      "",
      "worktree /repo__worktrees/feature",
      "HEAD def456",
      "detached",
      "",
    ].join("\n");

    expect(parseGitWorktreePorcelain(output)).toEqual([
      {
        path: "/repo",
        head: "abc123",
        branch: "main",
        detached: false,
        bare: false,
      },
      {
        path: "/repo__worktrees/feature",
        head: "def456",
        branch: null,
        detached: true,
        bare: false,
      },
    ]);
  });
});

describe("git worktree path resolution", () => {
  let repoRoot = "";

  afterEach(async () => {
    if (repoRoot) {
      await rm(repoRoot, { recursive: true, force: true });
      repoRoot = "";
    }
  });

  it("resolves the worktree root and worktree git admin dir for linked worktrees", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-git-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);

    await Bun.write(join(repoRoot, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);

    const worktreesRoot = join(repoRoot, "__worktrees");
    await mkdir(worktreesRoot, { recursive: true });
    const worktreePath = join(worktreesRoot, "feature");
    run(["git", "worktree", "add", "-b", "feature", worktreePath], repoRoot);

    expect(await resolveWorktreeRoot(worktreePath)).toBe(worktreePath);

    const gitDir = normalizePath(await resolveWorktreeGitDir(worktreePath));
    expect(gitDir).toContain("/.git/worktrees/feature");
  });

  it("resolves the git dir like `git rev-parse --git-dir` for roots, linked and relative worktrees, and subdirectories", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-gitdir-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "-c", "user.name=t", "-c", "user.email=t@e", "commit", "--allow-empty", "-m", "init"], repoRoot);
    const linked = join(repoRoot, "__worktrees", "linked");
    run(["git", "worktree", "add", "-b", "linked", linked], repoRoot);
    const relative = join(repoRoot, "__worktrees", "relative");
    run(["git", "worktree", "add", "--relative-paths", "-b", "relative", relative], repoRoot);
    const subdir = join(linked, "nested");
    await mkdir(subdir);

    for (const cwd of [repoRoot, linked, relative, subdir]) {
      const revParse = Bun.spawnSync(["git", "rev-parse", "--git-dir"], { cwd, stdout: "pipe" });
      const expected = resolve(cwd, new TextDecoder().decode(revParse.stdout).trim());
      expect(normalizePath(await resolveWorktreeGitDir(cwd))).toBe(normalizePath(expected));
    }
  });
});

describe("BunGitGateway", () => {
  let repoRoot = "";

  afterEach(async () => {
    if (repoRoot) {
      await rm(repoRoot, { recursive: true, force: true });
      repoRoot = "";
    }
  });

  it("creates and removes worktrees", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-gitgw-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);

    const gateway = new BunGitGateway();
    const worktreePath = join(repoRoot, "__worktrees", "feature-a");
    await mkdir(join(repoRoot, "__worktrees"), { recursive: true });

    await gateway.createWorktree({
      repoRoot,
      worktreePath,
      branch: "feature-a",
      mode: "new",
      baseBranch: "main",
    });

    expect(Bun.file(join(worktreePath, "README.md")).size).toBeGreaterThan(0);
    expect((await gateway.listWorktrees(repoRoot)).some((entry) => entry.path === worktreePath)).toBe(true);

    await gateway.removeWorktree({
      repoRoot,
      worktreePath,
    });

    expect((await gateway.listWorktrees(repoRoot)).some((entry) => entry.path === worktreePath)).toBe(false);
  });

  it("creates a worktree for an existing branch", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-gitgw-existing-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);
    run(["git", "checkout", "-b", "feature-existing"], repoRoot);
    run(["git", "checkout", "main"], repoRoot);

    const gateway = new BunGitGateway();
    const worktreePath = join(repoRoot, "__worktrees", "feature-existing");
    await mkdir(join(repoRoot, "__worktrees"), { recursive: true });

    await gateway.createWorktree({
      repoRoot,
      worktreePath,
      branch: "feature-existing",
      mode: "existing",
    });

    expect((await gateway.listWorktrees(repoRoot)).some((entry) => entry.path === worktreePath)).toBe(true);
    expect(read(["git", "branch", "--show-current"], worktreePath)).toBe("feature-existing");
  });

  it("keeps the event loop free while fetch, worktree add/remove and branch delete run", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-gitgw-async-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);
    // Slow git down deterministically: worktree add runs post-checkout, fetch runs the ext:: transport.
    await Bun.write(join(repoRoot, ".git", "hooks", "post-checkout"), "#!/bin/sh\nsleep 0.3\n");
    run(["chmod", "+x", join(repoRoot, ".git", "hooks", "post-checkout")], repoRoot);
    run(["git", "config", "protocol.ext.allow", "always"], repoRoot);
    run(["git", "remote", "add", "origin", "ext::sh -c sleep% 0.3;% exit% 1"], repoRoot);

    // A timer can only fire before the call settles if git runs without blocking the loop.
    const timerFiresDuring = async (call: () => Promise<unknown>): Promise<boolean> => {
      let fired = false;
      setTimeout(() => {
        fired = true;
      }, 0);
      const pending = call();
      expect(pending).toBeInstanceOf(Promise);
      await pending;
      return fired;
    };

    const gateway = new BunGitGateway();
    const worktreePath = join(repoRoot, "__worktrees", "feature-async");

    expect(await timerFiresDuring(() => gateway.fetchBranch(repoRoot, "origin", "main"))).toBe(true);
    expect(await timerFiresDuring(() => gateway.createWorktree({
      repoRoot,
      worktreePath,
      branch: "feature-async",
      mode: "new",
      baseBranch: "main",
    }))).toBe(true);
    expect(await timerFiresDuring(() => gateway.removeWorktree({ repoRoot, worktreePath, force: true }))).toBe(true);
    expect(await timerFiresDuring(() => gateway.deleteBranch(repoRoot, "feature-async", true))).toBe(true);
    expect(await gateway.listLocalBranches(repoRoot)).toEqual(["main"]);
  });

  it("lists local branches", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-gitgw-branches-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);
    run(["git", "checkout", "-b", "feature-a"], repoRoot);
    run(["git", "checkout", "-b", "feature-b", "main"], repoRoot);
    run(["git", "checkout", "main"], repoRoot);

    expect(await listLocalGitBranches(repoRoot)).toEqual(["feature-a", "feature-b", "main"]);
  });

  it("merges a source branch into a target branch", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-mergegw-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);

    run(["git", "checkout", "-b", "feature-b"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\nfeature change\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "feature"], repoRoot);
    run(["git", "checkout", "main"], repoRoot);

    const gateway = new BunGitGateway();
    await gateway.mergeBranch({
      repoRoot,
      sourceBranch: "feature-b",
      targetBranch: "main",
    });

    const log = Bun.spawnSync(["git", "log", "--oneline", "--max-count", "1"], {
      cwd: repoRoot,
      stdout: "pipe",
    });
    const text = new TextDecoder().decode(log.stdout);
    expect(text).toContain("Merge branch 'feature-b'");
  });

  it("restores the original branch after a successful merge into another target branch", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-merge-restore-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);

    run(["git", "checkout", "-b", "feature-restore"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\nfeature change\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "feature"], repoRoot);
    run(["git", "checkout", "-b", "dev", "main"], repoRoot);

    const gateway = new BunGitGateway();
    await gateway.mergeBranch({
      repoRoot,
      sourceBranch: "feature-restore",
      targetBranch: "main",
    });

    expect(await gateway.currentBranch(repoRoot)).toBe("dev");
    expect(read(["git", "log", "--oneline", "--max-count", "1", "main"], repoRoot).includes("Merge branch 'feature-restore'")).toBe(true);
  });

  it("aborts the merge and restores the original branch when merge conflicts", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-merge-conflict-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "base\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);

    run(["git", "checkout", "-b", "feature-conflict"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "feature branch change\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "feature change"], repoRoot);

    run(["git", "checkout", "main"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "main branch change\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "main change"], repoRoot);

    run(["git", "checkout", "-b", "dev"], repoRoot);

    const gateway = new BunGitGateway();
    await expect(
      gateway.mergeBranch({
        repoRoot,
        sourceBranch: "feature-conflict",
        targetBranch: "main",
      }),
    ).rejects.toThrow();

    expect(await gateway.currentBranch(repoRoot)).toBe("dev");
    const mergeHead = Bun.spawnSync(["git", "rev-parse", "-q", "--verify", "MERGE_HEAD"], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(mergeHead.exitCode).not.toBe(0);
    expect(read(["git", "show", "main:README.md"], repoRoot)).toBe("main branch change");
  });

  it("reads dirty state, ahead count, and current commit", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-statusgw-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);
    run(["git", "checkout", "-b", "feature-status"], repoRoot);
    run(["git", "branch", "--set-upstream-to=main", "feature-status"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\nfeature status\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "feature work"], repoRoot);

    const cleanStatus = await readGitWorktreeStatus(repoRoot);
    expect(cleanStatus.dirty).toBe(false);
    expect(cleanStatus.aheadCount).toBe(1);
    expect(cleanStatus.currentCommit).not.toBeNull();

    await Bun.write(join(repoRoot, "README.md"), "# repo\nfeature status\ndirty\n");
    const dirtyStatus = await new BunGitGateway().readWorktreeStatus(repoRoot);
    expect(dirtyStatus.dirty).toBe(true);
    expect(dirtyStatus.aheadCount).toBe(1);
    expect(dirtyStatus.currentCommit).toBe(cleanStatus.currentCommit);
  });

  it("reads short git status output for added and deleted files", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-status-lines-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\n");
    await Bun.write(join(repoRoot, "removed.txt"), "remove me\n");
    run(["git", "add", "README.md", "removed.txt"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);

    await Bun.write(join(repoRoot, "added.txt"), "add me\n");
    run(["git", "add", "added.txt"], repoRoot);
    run(["git", "rm", "removed.txt"], repoRoot);

    const status = await new BunGitGateway().readStatus(repoRoot);
    expect(status).toContain("A  added.txt");
    expect(status).toContain("D  removed.txt");
  });
});

describe("stale worktree resilience", () => {
  let repoRoot = "";

  afterEach(async () => {
    if (repoRoot) {
      await rm(repoRoot, { recursive: true, force: true });
      repoRoot = "";
    }
  });

  it("does not throw posix_spawn ENOENT for tryRunGit-backed callers when cwd is missing", async () => {
    // Regression for the crash: Bun.spawnSync throws synchronously when cwd is gone.
    // tryRunGit-backed callers (readDiff, listUnpushedCommits, fetchBranch, ...) must
    // surface this as a normal failure, not propagate the throw.
    const gateway = new BunGitGateway();
    expect(await gateway.readDiff("/tmp/webmux-missing-xyz-12345-does-not-exist")).toBe("");
    expect(await gateway.listUnpushedCommits("/tmp/webmux-missing-xyz-12345-does-not-exist")).toEqual([]);
  });

  it("throws a controlled error when runGit is invoked against a missing cwd", () => {
    // runGit-backed callers re-raise with a readable message that names the cwd —
    // not a bare posix_spawn stack trace.
    expect(() => listLocalGitBranches("/tmp/webmux-missing-xyz-12345-does-not-exist"))
      .toThrow(/cwd=\/tmp\/webmux-missing-xyz-12345-does-not-exist/);
  });

  it("worktreeEntryPathExists rejects missing paths", () => {
    expect(worktreeEntryPathExists({
      path: "/tmp/webmux-missing-xyz-12345-does-not-exist",
      head: null,
      branch: null,
      detached: false,
      bare: false,
    })).toBe(false);
  });

  it("filterLiveWorktreeEntries drops stale entries and keeps live ones", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-filter-live-"));
    expect(filterLiveWorktreeEntries([
      { path: repoRoot, head: "abc", branch: "main", detached: false, bare: false },
      { path: "/tmp/webmux-missing-xyz-12345-does-not-exist", head: "def", branch: "stale", detached: false, bare: false },
    ])).toEqual([
      { path: repoRoot, head: "abc", branch: "main", detached: false, bare: false },
    ]);
  });

  it("BunGitGateway.listLiveWorktrees omits registrations whose directory was deleted", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-stale-wt-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);

    const worktreePath = join(repoRoot, "__worktrees", "stale");
    await mkdir(join(repoRoot, "__worktrees"), { recursive: true });
    run(["git", "worktree", "add", "-b", "stale", worktreePath], repoRoot);

    await rm(worktreePath, { recursive: true, force: true });

    // Raw list keeps the dangling registration (semantics preserved for removeGitWorktree).
    expect((await listGitWorktrees(repoRoot)).some((entry) => entry.path === worktreePath)).toBe(true);

    // Live list filters it out.
    const gateway = new BunGitGateway();
    expect((await gateway.listLiveWorktrees(repoRoot)).some((entry) => entry.path === worktreePath)).toBe(false);
    expect((await gateway.listLiveWorktrees(repoRoot)).some((entry) => entry.path === repoRoot)).toBe(true);
  });
});

describe("removeGitWorktree", () => {
  it("cleans up the leftover directory when git already unregistered the worktree", async () => {
    const removedPaths: string[] = [];

    await removeGitWorktree(
      {
        repoRoot: "/repo",
        worktreePath: "/repo/__worktrees/feature-a",
        force: true,
      },
      {
        tryRunGit: async () => ({
          ok: false,
          stderr: "error: failed to delete '/repo/__worktrees/feature-a': Directory not empty",
        }),
        listWorktrees: async () => [
          {
            path: "/repo",
            head: "abc123",
            branch: "main",
            detached: false,
            bare: false,
          },
        ],
        removeDirectory: async (path) => {
          removedPaths.push(path);
        },
      },
    );

    expect(removedPaths).toEqual(["/repo/__worktrees/feature-a"]);
  });

  it("surfaces the git error when the worktree is still registered", async () => {
    await expect(
      removeGitWorktree(
        {
          repoRoot: "/repo",
          worktreePath: "/repo/__worktrees/feature-a",
          force: true,
        },
        {
          tryRunGit: async () => ({
            ok: false,
            stderr: "error: failed to delete '/repo/__worktrees/feature-a': Directory not empty",
          }),
          listWorktrees: async () => [
            {
              path: "/repo",
              head: "abc123",
              branch: "main",
              detached: false,
              bare: false,
            },
            {
              path: "/repo/__worktrees/feature-a",
              head: "def456",
              branch: "feature-a",
              detached: false,
              bare: false,
            },
          ],
        },
      ),
    ).rejects.toThrow("git worktree remove --force /repo/__worktrees/feature-a failed");
  });
});

describe("BunGitGateway async contract", () => {
  let repoRoot = "";

  afterEach(async () => {
    if (repoRoot) await rm(repoRoot, { recursive: true, force: true });
    repoRoot = "";
  });

  async function initRepo(prefix: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), prefix));
    run(["git", "init", "-b", "main"], root);
    run(["git", "config", "user.name", "Test User"], root);
    run(["git", "config", "user.email", "test@example.com"], root);
    await Bun.write(join(root, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], root);
    run(["git", "commit", "-m", "init"], root);
    return root;
  }

  // A blocking (spawnSync) implementation finishes before a 0ms timer can fire, even when
  // wrapped in an async function, so this fails for any git call that blocks the loop.
  async function timerFiresDuring(call: () => Promise<unknown>): Promise<boolean> {
    let fired = false;
    setTimeout(() => {
      fired = true;
    }, 0);
    const pending = call();
    expect(pending).toBeInstanceOf(Promise);
    await pending;
    return fired;
  }

  it("keeps the event loop free for every read and checkout-moving git command", async () => {
    repoRoot = await initRepo("webmux-gitgw-async-all-");
    run(["git", "config", "protocol.ext.allow", "always"], repoRoot);
    run(["git", "remote", "add", "origin", "ext::sh -c sleep% 0.3;% exit% 1"], repoRoot);
    run(["git", "branch", "feature"], repoRoot);
    run(["git", "branch", "ahead"], repoRoot);
    const subdir = join(repoRoot, "nested");
    await mkdir(subdir);
    await Bun.write(join(repoRoot, "README.md"), "# changed\n");

    const gateway = new BunGitGateway();
    const calls: Array<[string, () => Promise<unknown>]> = [
      ["resolveRepoRoot", () => gateway.resolveRepoRoot(subdir)],
      ["resolveWorktreeRoot", () => gateway.resolveWorktreeRoot(subdir)],
      // From a subdirectory .git can't be read directly, so this takes the rev-parse fallback.
      ["resolveWorktreeGitDir", () => gateway.resolveWorktreeGitDir(subdir)],
      ["listWorktrees", () => gateway.listWorktrees(repoRoot)],
      ["listLiveWorktrees", () => gateway.listLiveWorktrees(repoRoot)],
      ["listLocalBranches", () => gateway.listLocalBranches(repoRoot)],
      ["listRemoteBranches", () => gateway.listRemoteBranches(repoRoot)],
      ["readStatus", () => gateway.readStatus(repoRoot)],
      ["currentBranch", () => gateway.currentBranch(repoRoot)],
      ["readDiff", () => gateway.readDiff(repoRoot)],
      ["listUnpushedCommits", () => gateway.listUnpushedCommits(repoRoot)],
      ["hardReset", () => gateway.hardReset(repoRoot, "HEAD")],
      ["fastForwardMerge", () => gateway.fastForwardMerge(repoRoot, "ahead")],
      ["mergeBranch", () => gateway.mergeBranch({ repoRoot, sourceBranch: "feature", targetBranch: "main" })],
    ];

    // Bun's first spawn in a process does one-time setup that delays the first timer.
    await gateway.currentBranch(repoRoot);
    const blocking: string[] = [];
    for (const [name, call] of calls) {
      if (!(await timerFiresDuring(call))) blocking.push(name);
    }
    expect(blocking).toEqual([]);
  });

  it("does not let a fast-forward run in the middle of a merge on the same repo", async () => {
    repoRoot = await initRepo("webmux-gitgw-serialize-");
    run(["git", "checkout", "-b", "feature"], repoRoot);
    await Bun.write(join(repoRoot, "feature.txt"), "feature\n");
    run(["git", "add", "feature.txt"], repoRoot);
    run(["git", "commit", "-m", "feature"], repoRoot);
    run(["git", "checkout", "main"], repoRoot);
    run(["git", "checkout", "-b", "other"], repoRoot);
    run(["git", "checkout", "-b", "other-ahead"], repoRoot);
    await Bun.write(join(repoRoot, "other.txt"), "other\n");
    run(["git", "add", "other.txt"], repoRoot);
    run(["git", "commit", "-m", "other ahead"], repoRoot);
    const otherAhead = read(["git", "rev-parse", "HEAD"], repoRoot);
    run(["git", "checkout", "other"], repoRoot);
    // Each checkout (into main, then back to other) holds the merge open for 0.5s.
    await Bun.write(join(repoRoot, ".git", "hooks", "post-checkout"), "#!/bin/sh\nsleep 0.5\n");
    run(["chmod", "+x", join(repoRoot, ".git", "hooks", "post-checkout")], repoRoot);

    const gateway = new BunGitGateway();
    const merge = gateway.mergeBranch({ repoRoot, sourceBranch: "feature", targetBranch: "main" });
    // By now the merge has switched the checkout to main and is still inside the hook.
    await Bun.sleep(200);
    const fastForward = gateway.fastForwardMerge(repoRoot, "other-ahead");
    await merge;
    const fastForwardResult = await fastForward;

    // Serialized: the fast-forward lands on "other" once the merge has restored it.
    // Interleaved, it would have fast-forwarded main mid-merge instead.
    expect(fastForwardResult.ok).toBe(true);
    expect(read(["git", "branch", "--show-current"], repoRoot)).toBe("other");
    expect(read(["git", "rev-parse", "other"], repoRoot)).toBe(otherAhead);
    expect(read(["git", "log", "--format=%s", "main"], repoRoot).split("\n")).not.toContain("other ahead");
    expect(read(["git", "log", "--format=%s", "main"], repoRoot).split("\n")).toContain("feature");
  });
});
