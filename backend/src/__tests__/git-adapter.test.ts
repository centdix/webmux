import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BunGitGateway,
  filterLiveWorktreeEntries,
  listGitWorktrees,
  listLocalGitBranches,
  parseGitStatusPorcelainV2,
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

describe("parseGitStatusPorcelainV2", () => {
  const oid = "0e0938077303a8994a0905fe6a85fb6d948e1c9d";

  it("parses a clean branch with an upstream", () => {
    const output = [`# branch.oid ${oid}`, "# branch.head main", "# branch.upstream origin/main", "# branch.ab +0 -0"];
    expect(parseGitStatusPorcelainV2(output.join("\n"))).toEqual({
      dirty: false,
      currentCommit: oid,
      branch: "main",
    });
  });

  it("marks tracked changes as dirty", () => {
    const output = [
      `# branch.oid ${oid}`,
      "# branch.head main",
      `1 .M N... 100644 100644 100644 ${oid} ${oid} README.md`,
    ];
    expect(parseGitStatusPorcelainV2(output.join("\n")).dirty).toBe(true);
  });

  it("marks untracked files as dirty, like git status --porcelain", () => {
    const output = [`# branch.oid ${oid}`, "# branch.head main", "? notes.txt"];
    expect(parseGitStatusPorcelainV2(output.join("\n")).dirty).toBe(true);
  });

  it("returns a null branch on a detached HEAD", () => {
    const parsed = parseGitStatusPorcelainV2([`# branch.oid ${oid}`, "# branch.head (detached)"].join("\n"));
    expect(parsed.branch).toBeNull();
    expect(parsed.currentCommit).toBe(oid);
  });

  it("returns a null commit before the initial commit", () => {
    const parsed = parseGitStatusPorcelainV2(["# branch.oid (initial)", "# branch.head main"].join("\n"));
    expect(parsed.currentCommit).toBeNull();
    expect(parsed.branch).toBe("main");
    expect(parsed.dirty).toBe(false);
  });
});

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
    expect(
      await timerFiresDuring(() =>
        gateway.createWorktree({
          repoRoot,
          worktreePath,
          branch: "feature-async",
          mode: "new",
          baseBranch: "main",
        }),
      ),
    ).toBe(true);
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

  it("reads dirty state, ahead count, and current commit", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-statusgw-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "init"], repoRoot);
    run(["git", "checkout", "-b", "feature-status"], repoRoot);
    await Bun.write(join(repoRoot, "README.md"), "# repo\nfeature status\n");
    run(["git", "add", "README.md"], repoRoot);
    run(["git", "commit", "-m", "feature work"], repoRoot);

    const cleanStatus = await readGitWorktreeStatus(repoRoot);
    expect(cleanStatus.dirty).toBe(false);
    expect(cleanStatus.aheadCount).toBe(2);
    expect(cleanStatus.currentCommit).not.toBeNull();

    await Bun.write(join(repoRoot, "README.md"), "# repo\nfeature status\ndirty\n");
    const dirtyStatus = await new BunGitGateway().readWorktreeStatus(repoRoot);
    expect(dirtyStatus.dirty).toBe(true);
    expect(dirtyStatus.aheadCount).toBe(2);
    expect(dirtyStatus.currentCommit).toBe(cleanStatus.currentCommit);
  });

  it("counts commits on no remote branch when no upstream is set", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-status-noupstream-"));
    const remote = join(repoRoot, "remote.git");
    const clone = join(repoRoot, "clone");
    run(["git", "init", "--bare", "-b", "main", remote], repoRoot);
    run(["git", "clone", remote, clone], repoRoot);
    run(["git", "config", "user.name", "Test User"], clone);
    run(["git", "config", "user.email", "test@example.com"], clone);
    await Bun.write(join(clone, "README.md"), "# repo\n");
    run(["git", "add", "README.md"], clone);
    run(["git", "commit", "-m", "init"], clone);
    run(["git", "push", "origin", "main"], clone);
    run(["git", "checkout", "-b", "local-only"], clone);
    await Bun.write(join(clone, "README.md"), "# repo\none\n");
    run(["git", "commit", "-am", "one"], clone);
    await Bun.write(join(clone, "README.md"), "# repo\ntwo\n");
    run(["git", "commit", "-am", "two"], clone);

    expect(await readGitWorktreeStatus(clone)).toEqual({
      dirty: false,
      aheadCount: 2,
      currentCommit: read(["git", "rev-parse", "HEAD"], clone),
    });

    run(["git", "checkout", "--detach"], clone);
    expect((await readGitWorktreeStatus(clone)).aheadCount).toBe(2);
  });

  it("ignores commits pushed under another branch name than the tracked one", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-status-other-branch-"));
    const remote = join(repoRoot, "remote.git");
    const clone = join(repoRoot, "clone");
    run(["git", "init", "--bare", "-b", "main", remote], repoRoot);
    run(["git", "clone", "-o", "fork", remote, clone], repoRoot);
    run(["git", "config", "user.name", "Test User"], clone);
    run(["git", "config", "user.email", "test@example.com"], clone);
    run(["git", "commit", "--allow-empty", "-m", "init"], clone);
    run(["git", "push", "fork", "main"], clone);
    run(["git", "checkout", "-b", "feature"], clone);
    run(["git", "push", "-u", "fork", "feature"], clone);
    run(["git", "commit", "--allow-empty", "-m", "next feature"], clone);
    run(["git", "push", "fork", "HEAD:next-feature"], clone);

    const gateway = new BunGitGateway();
    expect((await gateway.readWorktreeStatus(clone)).aheadCount).toBe(0);
    expect(await gateway.listUnpushedCommits(clone)).toEqual([]);

    run(["git", "commit", "--allow-empty", "-m", "local work"], clone);
    expect((await gateway.readWorktreeStatus(clone)).aheadCount).toBe(1);
    expect(await gateway.listUnpushedCommits(clone)).toEqual([
      { hash: read(["git", "rev-parse", "--short", "HEAD"], clone), message: "local work" },
    ]);
  });

  it("reads a repository before its initial commit", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-status-initial-"));
    run(["git", "init", "-b", "main"], repoRoot);
    expect(await readGitWorktreeStatus(repoRoot)).toEqual({ dirty: false, aheadCount: 0, currentCommit: null });

    await Bun.write(join(repoRoot, "untracked.txt"), "new\n");
    expect((await readGitWorktreeStatus(repoRoot)).dirty).toBe(true);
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
    expect(await gateway.readDiff("/tmp/webmux-missing-xyz-12345-does-not-exist", "HEAD", 1000)).toEqual({
      diff: "",
      truncated: false,
    });
    expect(await gateway.listUnpushedCommits("/tmp/webmux-missing-xyz-12345-does-not-exist")).toEqual([]);
  });

  it("throws a controlled error when runGit is invoked against a missing cwd", () => {
    // runGit-backed callers re-raise with a readable message that names the cwd —
    // not a bare posix_spawn stack trace.
    expect(() => listLocalGitBranches("/tmp/webmux-missing-xyz-12345-does-not-exist")).toThrow(
      /cwd=\/tmp\/webmux-missing-xyz-12345-does-not-exist/,
    );
  });

  it("worktreeEntryPathExists rejects missing paths", () => {
    expect(
      worktreeEntryPathExists({
        path: "/tmp/webmux-missing-xyz-12345-does-not-exist",
        head: null,
        branch: null,
        detached: false,
        bare: false,
      }),
    ).toBe(false);
  });

  it("filterLiveWorktreeEntries drops stale entries and keeps live ones", async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-filter-live-"));
    expect(
      filterLiveWorktreeEntries([
        { path: repoRoot, head: "abc", branch: "main", detached: false, bare: false },
        {
          path: "/tmp/webmux-missing-xyz-12345-does-not-exist",
          head: "def",
          branch: "stale",
          detached: false,
          bare: false,
        },
      ]),
    ).toEqual([{ path: repoRoot, head: "abc", branch: "main", detached: false, bare: false }]);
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
    run(["git", "remote", "add", "origin", join(repoRoot, "missing-remote")], repoRoot);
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
      ["readDiff", () => gateway.readDiff(repoRoot, "HEAD", 1000)],
      ["findForkPoint", () => gateway.findForkPoint(repoRoot, "main")],
      ["listUnpushedCommits", () => gateway.listUnpushedCommits(repoRoot)],
      ["hardReset", () => gateway.hardReset(repoRoot, "HEAD")],
      ["fastForwardMerge", () => gateway.fastForwardMerge(repoRoot, "ahead")],
    ];

    // Bun's first spawn in a process does one-time setup that delays the first timer.
    await gateway.currentBranch(repoRoot);
    // A fast git command can exit before a 0ms timer fires, so delay every spawned git.
    // A spawnSync implementation bypasses this wrapper and still blocks the timer.
    const realSpawn = Bun.spawn;
    // Bun.spawn's generic overloads accept no plain function, hence the cast.
    const delayedSpawn = (cmd: string[], options?: Parameters<typeof realSpawn>[1]) =>
      realSpawn(["sh", "-c", 'sleep 0.05; exec "$@"', "sh", ...cmd], options);
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation(delayedSpawn as typeof Bun.spawn);
    const blocking: string[] = [];
    try {
      for (const [name, call] of calls) {
        if (!(await timerFiresDuring(call))) blocking.push(name);
      }
    } finally {
      spawnSpy.mockRestore();
    }
    expect(blocking).toEqual([]);
  });

  it("does not let a hard reset run in the middle of a fast-forward on the same repo", async () => {
    repoRoot = await initRepo("webmux-gitgw-serialize-");
    const original = read(["git", "rev-parse", "HEAD"], repoRoot);
    run(["git", "checkout", "-b", "ahead"], repoRoot);
    await Bun.write(join(repoRoot, "ahead.txt"), "ahead\n");
    run(["git", "add", "ahead.txt"], repoRoot);
    run(["git", "commit", "-m", "ahead"], repoRoot);
    const ahead = read(["git", "rev-parse", "HEAD"], repoRoot);
    run(["git", "checkout", "main"], repoRoot);
    // The fast-forward holds the queue open inside the post-merge hook, long enough for a reset to interleave.
    const merging = join(repoRoot, ".git", "merging");
    await Bun.write(join(repoRoot, ".git", "hooks", "post-merge"), `#!/bin/sh\ntouch "${merging}"\nsleep 0.2\n`);
    run(["chmod", "+x", join(repoRoot, ".git", "hooks", "post-merge")], repoRoot);

    const gateway = new BunGitGateway();
    const fastForward = gateway.fastForwardMerge(repoRoot, "ahead");
    while (!(await Bun.file(merging).exists())) await Bun.sleep(5);
    const reset = gateway.hardReset(repoRoot, original);
    expect((await fastForward).ok).toBe(true);
    expect((await reset).ok).toBe(true);

    // Serialized: the reset runs after the fast-forward. Interleaved, HEAD would end on "ahead".
    expect(read(["git", "rev-parse", "HEAD"], repoRoot)).toBe(original);
    expect(read(["git", "rev-parse", "ahead"], repoRoot)).toBe(ahead);
  });
});

describe("BunGitGateway branch diff", () => {
  const gateway = new BunGitGateway();
  let repoRoot = "";

  async function commit(file: string, content: string): Promise<void> {
    await Bun.write(join(repoRoot, file), content);
    run(["git", "add", file], repoRoot);
    run(["git", "commit", "-m", file], repoRoot);
  }

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), "webmux-branchdiff-"));
    run(["git", "init", "-b", "main"], repoRoot);
    run(["git", "config", "user.name", "Test User"], repoRoot);
    run(["git", "config", "user.email", "test@example.com"], repoRoot);
    await commit("base.txt", "base\n");
    run(["git", "checkout", "-b", "feature"], repoRoot);
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it("covers committed, unstaged and untracked changes without touching the index", async () => {
    await commit("committed.txt", "one\n");
    await Bun.write(join(repoRoot, "base.txt"), "edited\n");
    await Bun.write(join(repoRoot, "sub/new.txt"), "fresh\n");
    await Bun.write(join(repoRoot, ".gitignore"), "ignored.txt\n");
    await Bun.write(join(repoRoot, "ignored.txt"), "secret\n");
    const status = read(["git", "status", "--short"], repoRoot);

    const { diff, truncated } = await gateway.readDiff(repoRoot, "main", 100_000);
    expect(truncated).toBe(false);
    for (const line of ["+one", "-base", "+edited", "+++ b/sub/new.txt", "+fresh"]) expect(diff).toContain(`${line}\n`);
    expect(diff).not.toContain("secret");
    expect(read(["git", "status", "--short"], repoRoot)).toBe(status);

    const uncommitted = await gateway.readDiff(repoRoot, "HEAD", 100_000);
    expect(uncommitted.diff).toContain("+fresh\n");
    expect(uncommitted.diff).not.toContain("+one\n");
  });

  it("still diffs when there is an untracked nested repo without commits", async () => {
    await mkdir(join(repoRoot, "nested"));
    run(["git", "init"], join(repoRoot, "nested"));
    await Bun.write(join(repoRoot, "nested/a.txt"), "a\n");
    await Bun.write(join(repoRoot, "odd [name]*.txt"), "fresh\n");
    expect((await gateway.readDiff(repoRoot, "HEAD", 100_000)).diff).toContain("+fresh\n");
  });

  it("stops at the last whole line within the limit", async () => {
    await Bun.write(join(repoRoot, "big.txt"), "é line\n".repeat(200_000));
    const { diff, truncated } = await gateway.readDiff(repoRoot, "HEAD", 5_000);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(diff)).toBeLessThanOrEqual(5_000);
    expect(diff.endsWith("+é line\n")).toBe(true);
  });

  it("finds where the branch left its base, ignoring a stale local or remote copy", async () => {
    run(["git", "checkout", "main"], repoRoot);
    run(["git", "update-ref", "refs/remotes/origin/main", "main"], repoRoot);
    await commit("later.txt", "later\n");
    const local = read(["git", "rev-parse", "main"], repoRoot).trim();
    run(["git", "checkout", "-B", "feature"], repoRoot);
    await commit("mine.txt", "mine\n");
    expect(await gateway.findForkPoint(repoRoot, "main")).toEqual({ base: "main", commit: local, commitCount: 1 });

    run(["git", "update-ref", "refs/remotes/origin/main", "main"], repoRoot);
    run(["git", "branch", "-f", "main", "main~1"], repoRoot);
    expect(await gateway.findForkPoint(repoRoot, "main")).toEqual({
      base: "origin/main",
      commit: local,
      commitCount: 1,
    });
    expect(await gateway.findForkPoint(repoRoot, "gone")).toBeNull();
  });
});
