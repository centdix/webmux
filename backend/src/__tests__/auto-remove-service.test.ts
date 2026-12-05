import { describe, expect, it } from "bun:test";
import type { GitGateway, GitWorktreeEntry } from "../adapters/git";
import type { PrEntry } from "../domain/model";
import { runAutoRemove, type AutoRemoveDependencies } from "../services/auto-remove-service";
import { makeUnmanagedWorktreeId } from "../services/worktree-identity";

const ROOT = "/repo";

function worktree(branch: string): GitWorktreeEntry {
  return { path: `/repo__wt/${branch}`, branch, bare: false } as GitWorktreeEntry;
}

/** Builds deps with fakes; records which worktree ids got removed. */
function makeDeps(opts: {
  worktrees: GitWorktreeEntry[];
  states: Map<string, PrEntry["state"][]> | null;
  dirty?: Set<string>;
  removing?: Set<string>;
  /** Paths whose directory is gone: git cannot resolve their git dir. */
  vanished?: Set<string>;
}): { deps: AutoRemoveDependencies; removed: string[] } {
  const removed: string[] = [];
  const removing = opts.removing ?? new Set<string>();
  const dirty = opts.dirty ?? new Set<string>();
  const vanished = opts.vanished ?? new Set<string>();

  const git = {
    listLiveWorktrees: () => [{ path: ROOT, branch: "main", bare: false }, ...opts.worktrees],
    resolveWorktreeGitDir: (path: string) => {
      if (vanished.has(path)) throw new Error(`git rev-parse failed in ${path}`);
      return path;
    },
    readWorktreeStatus: async (path: string) => ({
      dirty: dirty.has(path),
      aheadCount: 0,
      currentCommit: null,
    }),
  } as unknown as GitGateway;

  const deps: AutoRemoveDependencies = {
    git,
    projectRoot: ROOT,
    lifecycleService: {
      removeWorktree: async (worktreeId: string) => {
        removed.push(worktreeId);
      },
    } as unknown as AutoRemoveDependencies["lifecycleService"],
    notifications: { notify: () => {} } as unknown as AutoRemoveDependencies["notifications"],
    guards: {
      isRemoving: (worktreeId) => removing.has(worktreeId),
      withRemoving: async (worktreeId, _label, fn) => {
        removing.add(worktreeId);
        try {
          return await fn();
        } finally {
          removing.delete(worktreeId);
        }
      },
    },
    getBranchPrStates: async () => opts.states,
  };
  return { deps, removed };
}

describe("runAutoRemove", () => {
  it("removes a clean worktree whose PR is merged, without any prior open-state sync", async () => {
    const wt = worktree("feature");
    const { deps, removed } = makeDeps({
      worktrees: [wt],
      states: new Map([["feature", ["merged"]]]),
    });
    await runAutoRemove(deps);
    expect(removed).toEqual([makeUnmanagedWorktreeId(wt.path)]);
  });

  it("keeps a worktree whose PR is still open", async () => {
    const wt = worktree("feature");
    const { deps, removed } = makeDeps({
      worktrees: [wt],
      states: new Map([["feature", ["open"]]]),
    });
    await runAutoRemove(deps);
    expect(removed).toEqual([]);
  });

  it("keeps a worktree when any of its PRs across repos is not merged", async () => {
    // Same branch has a merged PR in one repo and an open PR in a linked repo.
    const wt = worktree("feature");
    const { deps, removed } = makeDeps({
      worktrees: [wt],
      states: new Map([["feature", ["merged", "open"]]]),
    });
    await runAutoRemove(deps);
    expect(removed).toEqual([]);
  });

  it("skips a merged worktree whose id is already being removed", async () => {
    const wt = worktree("feature");
    const { deps, removed } = makeDeps({
      worktrees: [wt],
      states: new Map([["feature", ["merged"]]]),
      removing: new Set([makeUnmanagedWorktreeId(wt.path)]),
    });
    await runAutoRemove(deps);
    expect(removed).toEqual([]);
  });

  it("keeps a merged worktree that is dirty", async () => {
    const wt = worktree("feature");
    const { deps, removed } = makeDeps({
      worktrees: [wt],
      states: new Map([["feature", ["merged"]]]),
      dirty: new Set([wt.path]),
    });
    await runAutoRemove(deps);
    expect(removed).toEqual([]);
  });

  it("skips a merged worktree whose directory vanished and still removes the others", async () => {
    const gone = worktree("gone");
    const wt = worktree("feature");
    const { deps, removed } = makeDeps({
      worktrees: [gone, wt],
      states: new Map([
        ["gone", ["merged"]],
        ["feature", ["merged"]],
      ]),
      vanished: new Set([gone.path]),
    });
    await runAutoRemove(deps);
    expect(removed).toEqual([makeUnmanagedWorktreeId(wt.path)]);
  });

  it("keeps a worktree that has no PR", async () => {
    const wt = worktree("feature");
    const { deps, removed } = makeDeps({ worktrees: [wt], states: new Map() });
    await runAutoRemove(deps);
    expect(removed).toEqual([]);
  });

  it("removes nothing when the PR state fetch is inconclusive", async () => {
    // A failed repo query (null) must not be read as "merged with no other PRs":
    // a transient gh failure on a linked repo could otherwise drop an open
    // cross-repo PR and remove a still-live worktree.
    const wt = worktree("feature");
    const { deps, removed } = makeDeps({ worktrees: [wt], states: null });
    await runAutoRemove(deps);
    expect(removed).toEqual([]);
  });
});
