import { readdirSync, readFileSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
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

export interface MergeGitBranchOptions {
  repoRoot: string;
  sourceBranch: string;
  targetBranch: string;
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

export type TryGitCommandResult =
  | { ok: true; stdout: string }
  | { ok: false; stderr: string };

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
  mergeBranch(opts: MergeGitBranchOptions): Promise<void>;
  currentBranch(repoRoot: string): Promise<string>;
  readDiff(cwd: string): Promise<string>;
  listUnpushedCommits(cwd: string): Promise<UnpushedCommit[]>;
  fetchBranch(repoRoot: string, remote: string, branch: string): Promise<TryGitCommandResult>;
  fastForwardMerge(repoRoot: string, ref: string): Promise<TryGitCommandResult>;
  hardReset(repoRoot: string, ref: string): Promise<TryGitCommandResult>;
}

type GitProcessResult =
  | { spawned: true; exitCode: number; stdout: string; stderr: string }
  | { spawned: false; stderr: string };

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

async function currentCheckoutRef(cwd: string): Promise<{ ref: string; branch: string | null }> {
  const symbolicRef = await tryRunGit(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd);
  if (symbolicRef.ok && symbolicRef.stdout.length > 0) {
    return {
      ref: symbolicRef.stdout,
      branch: symbolicRef.stdout,
    };
  }

  return {
    ref: await runGit(["rev-parse", "--verify", "HEAD"], cwd),
    branch: null,
  };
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
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/^origin\//, ""))
    // Defensive: some repos expose a bare symbolic `origin` ref alongside origin/*.
    .filter((name) => name !== "HEAD" && name !== "origin");
}

export async function readGitWorktreeStatus(cwd: string): Promise<GitWorktreeStatus> {
  const readAhead = async (): Promise<TryGitCommandResult> => {
    const upstream = await tryRunGit(["rev-list", "--count", "@{upstream}..HEAD"], cwd);
    if (upstream.ok) return upstream;
    // Fallback: counts commits not on any origin/* branch. May slightly over-count
    // on repos with many branches, but is a reasonable default when no upstream is set.
    return await tryRunGit(["rev-list", "--count", "HEAD", "--not", "--remotes=origin"], cwd);
  };
  const [status, commit, ahead] = await Promise.all([
    tryRunGit(["status", "--porcelain"], cwd),
    tryRunGit(["rev-parse", "HEAD"], cwd),
    readAhead(),
  ]);
  if (!status.ok) {
    throw new Error(`git status --porcelain failed: ${status.stderr || "exit 1"}`);
  }

  return {
    dirty: status.stdout.length > 0,
    aheadCount: ahead.ok ? parseInt(ahead.stdout, 10) || 0 : 0,
    currentCommit: commit.ok && commit.stdout.length > 0 ? commit.stdout : null,
  };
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
    throw new Error(`${failure}; cleanup failed: ${errorMessage(error)}`);
  }
}

async function mergeGitBranch(opts: MergeGitBranchOptions): Promise<void> {
  const current = await currentCheckoutRef(opts.repoRoot);
  const shouldRestore = current.branch !== opts.targetBranch;
  if (shouldRestore) {
    await runGit(["checkout", opts.targetBranch], opts.repoRoot);
  }

  let mergeError: string | null = null;
  const cleanupErrors: string[] = [];

  try {
    await runGit(["merge", "--no-ff", "--no-edit", opts.sourceBranch], opts.repoRoot);
  } catch (error) {
    mergeError = errorMessage(error);

    const abort = await tryRunGit(["merge", "--abort"], opts.repoRoot);
    if (!abort.ok && abort.stderr.length > 0 && !abort.stderr.includes("MERGE_HEAD missing")) {
      cleanupErrors.push(`merge abort failed: ${abort.stderr}`);
    }
  }

  if (shouldRestore) {
    const restore = await tryRunGit(["checkout", current.ref], opts.repoRoot);
    if (!restore.ok) {
      cleanupErrors.push(`restore checkout failed: ${restore.stderr}`);
    }
  }

  if (mergeError) {
    const suffix = cleanupErrors.length > 0 ? `; ${cleanupErrors.join("; ")}` : "";
    throw new Error(`${mergeError}${suffix}`);
  }
  if (cleanupErrors.length > 0) {
    throw new Error(cleanupErrors.join("; "));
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

  async mergeBranch(opts: MergeGitBranchOptions): Promise<void> {
    await serializeCheckoutMutation(resolve(opts.repoRoot), () => mergeGitBranch(opts));
  }

  async currentBranch(repoRoot: string): Promise<string> {
    return await runGit(["branch", "--show-current"], repoRoot);
  }

  async readDiff(cwd: string): Promise<string> {
    const result = await tryRunGit(["diff", "HEAD", "--no-color"], cwd);
    return result.ok ? result.stdout : "";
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
