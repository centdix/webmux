import { readdirSync, readFileSync, statSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createKeyedSerializer } from "../lib/async";

export interface GitWorktreeEntry {
  path: string;
  branch: string | null;
  head: string | null;
  detached: boolean;
  bare: boolean;
}

export type CreateWorktreeMode = "new" | "existing";

interface BaseCreateGitWorktreeOptions {
  repoRoot: string;
  worktreePath: string;
  branch: string;
}

export interface CreateNewGitWorktreeOptions extends BaseCreateGitWorktreeOptions {
  mode: "new";
  baseBranch?: string;
}

export interface CreateExistingGitWorktreeOptions extends BaseCreateGitWorktreeOptions {
  mode: "existing";
  startPoint?: string;
}

export type CreateGitWorktreeOptions = CreateNewGitWorktreeOptions | CreateExistingGitWorktreeOptions;

export interface RemoveGitWorktreeOptions {
  repoRoot: string;
  worktreePath: string;
  force?: boolean;
}

export interface GitWorktreeStatus {
  dirty: boolean;
  aheadCount: number;
  currentCommit: string | null;
}

export interface UnpushedCommit {
  hash: string;
  message: string;
}

export interface GitDiff {
  diff: string;
  /** The diff was longer than asked for: `diff` stops after its last whole line. */
  truncated: boolean;
}

/** Where a branch left another one. */
export interface GitForkPoint {
  /** The branch it left, as a ref git resolves, e.g. `origin/main`. */
  base: string;
  commit: string;
  /** Commits on HEAD since then. */
  commitCount: number;
}

export type TryGitCommandResult = { ok: true; stdout: string } | { ok: false; stderr: string };

export interface RemoveGitWorktreeDeps {
  tryRunGit?: (args: string[], cwd: string) => Promise<TryGitCommandResult>;
  listWorktrees?: (cwd: string) => Promise<GitWorktreeEntry[]>;
  removeDirectory?: (path: string) => Promise<void>;
}

export interface GitGateway {
  resolveRepoRoot(dir: string): Promise<string | null>;
  resolveWorktreeRoot(cwd: string): Promise<string>;
  resolveWorktreeGitDir(cwd: string): Promise<string>;
  listWorktrees(cwd: string): Promise<GitWorktreeEntry[]>;
  listLiveWorktrees(cwd: string): Promise<GitWorktreeEntry[]>;
  listLocalBranches(cwd: string): Promise<string[]>;
  listRemoteBranches(cwd: string): Promise<string[]>;
  readWorktreeStatus(cwd: string): Promise<GitWorktreeStatus>;
  readStatus(cwd: string): Promise<string>;
  createWorktree(opts: CreateGitWorktreeOptions): Promise<void>;
  removeWorktree(opts: RemoveGitWorktreeOptions): Promise<void>;
  deleteBranch(repoRoot: string, branch: string, force?: boolean): Promise<void>;
  currentBranch(repoRoot: string): Promise<string>;
  /** Changes in the working tree since `from`: committed, staged, unstaged and untracked. */
  readDiff(cwd: string, from: string, maxBytes: number): Promise<GitDiff>;
  /** Where HEAD left `branch` or its `origin` counterpart, whichever it left last. */
  findForkPoint(cwd: string, branch: string): Promise<GitForkPoint | null>;
  listUnpushedCommits(cwd: string): Promise<UnpushedCommit[]>;
  countUnsavedCommits(cwd: string, baseBranches: string[]): Promise<number>;
  fetchBranch(repoRoot: string, remote: string, branch: string): Promise<TryGitCommandResult>;
  fastForwardMerge(repoRoot: string, ref: string): Promise<TryGitCommandResult>;
  hardReset(repoRoot: string, ref: string): Promise<TryGitCommandResult>;
}

type GitProcessResult =
  { spawned: true; exitCode: number; stdout: string; stderr: string } | { spawned: false; stderr: string };

/** Every git command runs through Bun.spawn: a spawnSync would block the server's
 *  event loop (terminal output included) for as long as git runs. */
async function spawnGit(args: string[], cwd: string): Promise<GitProcessResult> {
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (error) {
    // Bun.spawn throws synchronously when cwd doesn't exist (posix_spawn ENOENT).
    return { spawned: false, stderr: `spawn error (cwd=${cwd}): ${errorMessage(error)}` };
  }
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { spawned: true, exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function runGit(args: string[], cwd: string): Promise<string> {
  const result = await spawnGit(args, cwd);
  if (!result.spawned) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || `exit ${result.exitCode}`}`);
  }
  return result.stdout;
}

async function tryRunGit(args: string[], cwd: string): Promise<TryGitCommandResult> {
  const result = await spawnGit(args, cwd);
  if (!result.spawned || result.exitCode !== 0) {
    return { ok: false, stderr: result.stderr };
  }
  return { ok: true, stdout: result.stdout };
}

/** Reads at most `maxBytes` of a git command's output, then stops the command. Null when it fails. */
async function readBoundedGitOutput(
  args: string[],
  cwd: string,
  maxBytes: number,
  env: Record<string, string>,
): Promise<{ output: string; truncated: boolean } | null> {
  let proc: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    proc = Bun.spawn(["git", ...args], {
      cwd,
      env: { ...Bun.env, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch {
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of proc.stdout) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > maxBytes) {
      proc.kill();
      await proc.exited;
      const kept = Buffer.concat(chunks).subarray(0, maxBytes);
      return { output: kept.subarray(0, kept.lastIndexOf("\n") + 1).toString(), truncated: true };
    }
  }
  if ((await proc.exited) !== 0) return null;
  return { output: Buffer.concat(chunks).toString(), truncated: false };
}

/** Diffs the working tree with untracked files as new files. They are listed in a copy of the git
 *  index: the worktree's own index stays untouched. */
async function readDiffWithUntracked(cwd: string, from: string, maxBytes: number): Promise<GitDiff> {
  const dir = await mkdtemp(join(tmpdir(), "webmux-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    await copyFile(join(await resolveWorktreeGitDir(cwd), "index"), env.GIT_INDEX_FILE);
    const listed = await readBoundedGitOutput(["ls-files", "--others", "--exclude-standard", "-z"], cwd, Infinity, env);
    // A nested repo is listed as a directory: git can't show its files, and may refuse to add it.
    const files = (listed?.output ?? "").split("\0").filter((path) => path && !path.endsWith("/"));
    if (files.length > 0) {
      const list = join(dir, "untracked");
      await Bun.write(list, files.join("\0"));
      const add = [
        "--literal-pathspecs",
        "add",
        "--intent-to-add",
        `--pathspec-from-file=${list}`,
        "--pathspec-file-nul",
      ];
      await readBoundedGitOutput(add, cwd, maxBytes, env);
    }
    const result = await readBoundedGitOutput(["diff", "--no-color", "--no-ext-diff", from], cwd, maxBytes, env);
    return { diff: result?.output ?? "", truncated: result?.truncated ?? false };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Commands that move the main checkout (checkout, merge, reset) must not interleave
 *  within one repo; module-level because several BunGitGateway instances share a repo. */
const serializeCheckoutMutation = createKeyedSerializer();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRegisteredWorktree(entries: GitWorktreeEntry[], worktreePath: string): boolean {
  const resolvedPath = resolve(worktreePath);
  return entries.some((entry) => resolve(entry.path) === resolvedPath);
}

async function removeDirectory(path: string): Promise<void> {
  await rm(path, {
    recursive: true,
    force: true,
  });
}

/**
 * Resolve the git repo root for a directory. If `dir` is already inside a git
 * repo, returns its toplevel. If not (e.g. a worktree-root container), scans
 * immediate children for a git worktree and resolves the main repo from there.
 * Returns null when no repo can be found.
 */
export async function resolveRepoRoot(dir: string): Promise<string | null> {
  const direct = await tryRunGit(["rev-parse", "--show-toplevel"], dir);
  if (direct.ok) return resolve(dir, direct.stdout);

  // dir is not a git repo — check if it's a worktree container
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  for (const entry of entries) {
    const child = join(dir, entry);
    try {
      if (!statSync(child).isDirectory()) continue;
    } catch {
      continue;
    }
    const childResult = await tryRunGit(["rev-parse", "--show-toplevel"], child);
    if (childResult.ok) return resolve(child, childResult.stdout);
  }
  return null;
}

export async function resolveWorktreeRoot(cwd: string): Promise<string> {
  const output = await runGit(["rev-parse", "--show-toplevel"], cwd);
  return resolve(cwd, output);
}

/** The git dir named by `<cwd>/.git` (a directory, or a `gitdir:` file in a linked
 *  worktree), or null when cwd is not a worktree root. */
function readDotGitDir(cwd: string): string | null {
  const dotGit = join(cwd, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const match = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"));
    return match?.[1] ? resolve(cwd, match[1].trim()) : null;
  } catch {
    return null;
  }
}

export async function resolveWorktreeGitDir(cwd: string): Promise<string> {
  // Reading .git avoids a git spawn on every reconcile and poll; rev-parse covers the rest.
  const fromDotGit = readDotGitDir(cwd);
  if (fromDotGit) return fromDotGit;
  const output = await runGit(["rev-parse", "--git-dir"], cwd);
  return resolve(cwd, output);
}

export function parseGitWorktreePorcelain(output: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | null = null;

  const flush = (): void => {
    if (current?.path) entries.push(current);
    current = null;
  };

  for (const rawLine of output.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line) {
      flush();
      continue;
    }

    if (line.startsWith("worktree ")) {
      flush();
      current = {
        path: line.slice("worktree ".length),
        branch: null,
        head: null,
        detached: false,
        bare: false,
      };
      continue;
    }

    if (!current) continue;

    if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
      continue;
    }

    if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
      continue;
    }

    if (line === "detached") {
      current.detached = true;
      continue;
    }

    if (line === "bare") {
      current.bare = true;
    }
  }

  flush();
  return entries;
}

export async function listGitWorktrees(cwd: string): Promise<GitWorktreeEntry[]> {
  const output = await runGit(["worktree", "list", "--porcelain"], cwd);
  return parseGitWorktreePorcelain(output);
}

export function worktreeEntryPathExists(entry: GitWorktreeEntry): boolean {
  try {
    return statSync(entry.path).isDirectory();
  } catch {
    return false;
  }
}

export function filterLiveWorktreeEntries(entries: GitWorktreeEntry[]): GitWorktreeEntry[] {
  return entries.filter(worktreeEntryPathExists);
}

export async function listLocalGitBranches(cwd: string): Promise<string[]> {
  const output = await runGit(["for-each-ref", "--format=%(refname:short)", "refs/heads"], cwd);
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export async function listRemoteGitBranches(cwd: string): Promise<string[]> {
  // A failed fetch (e.g. no network) still lists whatever is cached locally.
  await tryRunGit(["fetch", "--prune", "origin"], cwd);
  const output = await runGit(["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"], cwd);
  return (
    output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => line.replace(/^origin\//, ""))
      // Defensive: some repos expose a bare symbolic `origin` ref alongside origin/*.
      .filter((name) => name !== "HEAD" && name !== "origin")
  );
}

export interface GitPorcelainV2Status {
  dirty: boolean;
  currentCommit: string | null;
  branch: string | null;
  /** Commits ahead/behind the upstream; null when no upstream is tracked (or it is gone). */
  ahead: number | null;
  behind: number | null;
}

/** Parses `git status --porcelain=v2 --branch`: `#` lines are headers, any other line is a change. */
export function parseGitStatusPorcelainV2(output: string): GitPorcelainV2Status {
  const status: GitPorcelainV2Status = { dirty: false, currentCommit: null, branch: null, ahead: null, behind: null };
  for (const line of output.split("\n")) {
    if (line.length === 0) continue;
    if (!line.startsWith("# ")) {
      status.dirty = true;
      continue;
    }
    const [key, ...rest] = line.slice(2).split(" ");
    const value = rest.join(" ");
    if (key === "branch.oid") {
      status.currentCommit = value === "(initial)" ? null : value;
    } else if (key === "branch.head") {
      status.branch = value === "(detached)" ? null : value;
    } else if (key === "branch.ab") {
      const match = /^\+(\d+) -(\d+)$/.exec(value);
      if (match) {
        status.ahead = parseInt(match[1], 10);
        status.behind = parseInt(match[2], 10);
      }
    }
  }
  return status;
}

export async function readGitWorktreeStatus(cwd: string): Promise<GitWorktreeStatus> {
  const status = await tryRunGit(["status", "--porcelain=v2", "--branch"], cwd);
  if (!status.ok) {
    throw new Error(`git status --porcelain=v2 --branch failed: ${status.stderr || "exit 1"}`);
  }
  const parsed = parseGitStatusPorcelainV2(status.stdout);

  let aheadCount = parsed.ahead ?? 0;
  if (parsed.ahead === null && parsed.currentCommit !== null) {
    // No upstream: count commits not on any origin/* branch. May slightly over-count
    // on repos with many branches, but is a reasonable default when no upstream is set.
    const fallback = await tryRunGit(["rev-list", "--count", "HEAD", "--not", "--remotes=origin"], cwd);
    aheadCount = fallback.ok ? parseInt(fallback.stdout, 10) || 0 : 0;
  }

  return { dirty: parsed.dirty, aheadCount, currentCommit: parsed.currentCommit };
}

/** Counts the commits on HEAD that removing the worktree would lose: those on
 *  no remote-tracking branch and in none of `baseBranches` (the missing ones are ignored). */
export async function countGitUnsavedCommits(cwd: string, baseBranches: string[]): Promise<number> {
  const bases = await Promise.all(
    baseBranches.map(async (branch) => {
      const resolved = await tryRunGit(["rev-parse", "--verify", "--quiet", `${branch}^{commit}`], cwd);
      return resolved.ok ? resolved.stdout : null;
    }),
  );
  const existing = bases.filter((commit): commit is string => commit !== null);
  const output = await runGit(["rev-list", "--count", "HEAD", "--not", "--remotes", ...existing], cwd);
  return parseInt(output, 10) || 0;
}

export async function removeGitWorktree(
  opts: RemoveGitWorktreeOptions,
  deps: RemoveGitWorktreeDeps = {},
): Promise<void> {
  const args = ["worktree", "remove"];
  if (opts.force) args.push("--force");
  args.push(opts.worktreePath);

  const result = await (deps.tryRunGit ?? tryRunGit)(args, opts.repoRoot);
  if (result.ok) {
    return;
  }

  const failure = `git ${args.join(" ")} failed: ${result.stderr || "exit 1"}`;
  const remainingWorktrees = await (deps.listWorktrees ?? listGitWorktrees)(opts.repoRoot);
  if (isRegisteredWorktree(remainingWorktrees, opts.worktreePath)) {
    throw new Error(failure);
  }

  try {
    await (deps.removeDirectory ?? removeDirectory)(opts.worktreePath);
  } catch (error) {
    throw new Error(`${failure}; cleanup failed: ${errorMessage(error)}`, { cause: error });
  }
}

export class BunGitGateway implements GitGateway {
  async resolveRepoRoot(dir: string): Promise<string | null> {
    return await resolveRepoRoot(dir);
  }

  async resolveWorktreeRoot(cwd: string): Promise<string> {
    return await resolveWorktreeRoot(cwd);
  }

  async resolveWorktreeGitDir(cwd: string): Promise<string> {
    return await resolveWorktreeGitDir(cwd);
  }

  async listWorktrees(cwd: string): Promise<GitWorktreeEntry[]> {
    return await listGitWorktrees(cwd);
  }

  async listLiveWorktrees(cwd: string): Promise<GitWorktreeEntry[]> {
    return filterLiveWorktreeEntries(await listGitWorktrees(cwd));
  }

  async listLocalBranches(cwd: string): Promise<string[]> {
    return await listLocalGitBranches(cwd);
  }

  async listRemoteBranches(cwd: string): Promise<string[]> {
    return await listRemoteGitBranches(cwd);
  }

  async readWorktreeStatus(cwd: string): Promise<GitWorktreeStatus> {
    return await readGitWorktreeStatus(cwd);
  }

  async readStatus(cwd: string): Promise<string> {
    return await runGit(["status", "--short", "--untracked-files=all"], cwd);
  }

  async createWorktree(opts: CreateGitWorktreeOptions): Promise<void> {
    const args = ["worktree", "add"];
    if (opts.mode === "new") {
      args.push("--no-track", "-b", opts.branch, opts.worktreePath);
      if (opts.baseBranch) args.push(opts.baseBranch);
    } else {
      if (opts.startPoint) {
        args.push("-b", opts.branch, opts.worktreePath, opts.startPoint);
      } else {
        args.push(opts.worktreePath, opts.branch);
      }
    }
    await runGit(args, opts.repoRoot);
  }

  async removeWorktree(opts: RemoveGitWorktreeOptions): Promise<void> {
    await removeGitWorktree(opts);
  }

  async deleteBranch(repoRoot: string, branch: string, force = false): Promise<void> {
    await runGit(["branch", force ? "-D" : "-d", branch], repoRoot);
  }

  async currentBranch(repoRoot: string): Promise<string> {
    return await runGit(["branch", "--show-current"], repoRoot);
  }

  async readDiff(cwd: string, from: string, maxBytes: number): Promise<GitDiff> {
    try {
      return await readDiffWithUntracked(cwd, from, maxBytes);
    } catch {
      return { diff: "", truncated: false };
    }
  }

  async findForkPoint(cwd: string, branch: string): Promise<GitForkPoint | null> {
    const candidates = await Promise.all(
      [`origin/${branch}`, branch].map(async (base): Promise<GitForkPoint | null> => {
        const mergeBase = await tryRunGit(["merge-base", base, "HEAD"], cwd);
        if (!mergeBase.ok) return null;
        const count = await tryRunGit(["rev-list", "--count", `${mergeBase.stdout}..HEAD`], cwd);
        return count.ok ? { base, commit: mergeBase.stdout, commitCount: parseInt(count.stdout, 10) || 0 } : null;
      }),
    );
    return candidates
      .filter((candidate) => candidate !== null)
      .reduce<GitForkPoint | null>(
        (best, candidate) => (best && best.commitCount <= candidate.commitCount ? best : candidate),
        null,
      );
  }

  async countUnsavedCommits(cwd: string, baseBranches: string[]): Promise<number> {
    return await countGitUnsavedCommits(cwd, baseBranches);
  }

  async listUnpushedCommits(cwd: string): Promise<UnpushedCommit[]> {
    let result = await tryRunGit(["log", "--oneline", "@{upstream}..HEAD"], cwd);
    if (!result.ok) {
      // Fallback: see comment in readGitWorktreeStatus for trade-off
      result = await tryRunGit(["log", "--oneline", "HEAD", "--not", "--remotes=origin"], cwd);
    }
    if (!result.ok || !result.stdout) return [];
    return result.stdout
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => {
        const spaceIdx = line.indexOf(" ");
        return {
          hash: line.slice(0, spaceIdx),
          message: line.slice(spaceIdx + 1),
        };
      });
  }

  async fetchBranch(repoRoot: string, remote: string, branch: string): Promise<TryGitCommandResult> {
    return await tryRunGit(["fetch", remote, branch], repoRoot);
  }

  async fastForwardMerge(repoRoot: string, ref: string): Promise<TryGitCommandResult> {
    return await serializeCheckoutMutation(resolve(repoRoot), () => tryRunGit(["merge", "--ff-only", ref], repoRoot));
  }

  async hardReset(repoRoot: string, ref: string): Promise<TryGitCommandResult> {
    return await serializeCheckoutMutation(resolve(repoRoot), () => tryRunGit(["reset", "--hard", ref], repoRoot));
  }
}

/** Strict check: is `dir` itself inside a git work tree? Unlike
 *  git.resolveRepoRoot it never scans child directories, so a non-repo path is
 *  rejected rather than silently resolving to an unrelated nested repo. */
export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    const proc = Bun.spawn(["git", "rev-parse", "--is-inside-work-tree"], {
      cwd: dir,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}
