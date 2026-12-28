import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorktreePrs, updateWorktreePrs } from "../adapters/fs";
import type { PrEntry } from "../domain/model";
import { hasMergedBranchPr } from "../domain/policies";
import type { GhRunResult, GhRunner, PrSyncDeps, PrSyncState } from "../services/pr-service";
import {
  backoffKey,
  createPrSyncState,
  fetchBranchPrStates,
  linkOpenedPrs,
  syncPrStatus,
} from "../services/pr-service";

interface FakePr {
  number: number;
  branch: string;
  updatedAt: string;
  /** Epoch ms, 0 when absent. */
  createdAt?: number;
  /** Opened by someone else than the user. */
  foreign?: boolean;
}

interface GhCall {
  args: string[];
  cwd: string | undefined;
}

const PASSED_CHECK = {
  __typename: "CheckRun",
  name: "test",
  status: "COMPLETED",
  conclusion: "SUCCESS",
  detailsUrl: null,
};

/** A stub `gh` serving one GitHub repo per project dir (resolved from cwd, like
 *  `{owner}/{repo}` placeholders) plus repos addressed by an explicit slug. */
class FakeGh {
  readonly calls: GhCall[] = [];
  /** Slugs whose calls fail with a GitHub rate-limit error. */
  readonly rateLimited = new Set<string>();
  /** Slugs whose REST review-comments calls fail with a 403 rate limit (GraphQL still works). */
  readonly restRateLimited = new Set<string>();
  /** PRs (`slug#number`) GraphQL cannot resolve; the batch exits 1 with partial data. */
  readonly unresolvable = new Set<string>();
  /** Slugs GraphQL answers do not exist. */
  readonly missing = new Set<string>();
  /** Slugs whose calls fail with a non-rate-limit error. */
  readonly failing = new Set<string>();
  /** Final state of PRs that are no longer open, keyed `slug#number`. */
  readonly closedStates = new Map<string, "MERGED" | "CLOSED">();
  /** Runs while a query re-reading PRs by number is in flight. */
  onStatusCall: (() => Promise<void>) | null = null;
  /** Old slug → new slug of renamed repos; GitHub answers for both, with the new one. */
  readonly renamed = new Map<string, string>();
  private readonly repoByCwd = new Map<string, string>();
  private readonly prsBySlug = new Map<string, FakePr[]>();

  addRepo(slug: string, prs: FakePr[], cwd?: string): void {
    this.prsBySlug.set(slug, prs);
    if (cwd) this.repoByCwd.set(cwd, slug);
  }

  setAllUpdatedAt(slug: string, updatedAt: string): void {
    for (const pr of this.prsBySlug.get(slug) ?? []) pr.updatedAt = updatedAt;
  }

  setUpdatedAt(slug: string, number: number, updatedAt: string): void {
    const pr = this.prsBySlug.get(slug)?.find((p) => p.number === number);
    if (pr) pr.updatedAt = updatedAt;
  }

  etagFor(slug: string, number: number): string {
    return `"${slug}#${number}"`;
  }

  commentCalls(): GhCall[] {
    return this.calls.filter((c) => c.args[0] === "api" && c.args[1].includes("/comments"));
  }

  /** Queries for the open PRs of the worktree branches. */
  openPrsCalls(): GhCall[] {
    return this.graphqlCalls().filter((c) => c.args.some((a) => a.includes("headRefName: ")));
  }

  /** Queries re-reading the state of PRs by number. */
  statusCalls(): GhCall[] {
    return this.graphqlCalls().filter(
      (c) => c.args.some((a) => a.includes("pullRequest(number: ")) && !this.originCalls().includes(c),
    );
  }

  /** Queries asking where PRs come from. */
  originCalls(): GhCall[] {
    return this.graphqlCalls().filter((c) => c.args.some((a) => a.includes("viewerDidAuthor")));
  }

  private graphqlCalls(): GhCall[] {
    return this.calls.filter((c) => c.args[0] === "api" && c.args[1] === "graphql");
  }

  readonly run: GhRunner = async (args, cwd) => {
    this.calls.push({ args, cwd });
    const slug = this.slugOf(args, cwd);
    if (this.rateLimited.has(slug)) {
      return { timedOut: false, exitCode: 1, stdout: "", stderr: "GraphQL: API rate limit exceeded for user ID 1." };
    }
    if (this.missing.has(slug)) {
      const stdout = '{"data":{"repository":null},"errors":[{"type":"NOT_FOUND","path":["repository"]}]}';
      return { timedOut: false, exitCode: 1, stdout, stderr: "gh: Could not resolve to a Repository" };
    }
    if (this.failing.has(slug)) {
      return { timedOut: false, exitCode: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" };
    }
    if (args[0] === "repo" && args[1] === "view") {
      return { timedOut: false, exitCode: 0, stdout: `{"url":"https://github.com/${slug}"}\n`, stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "list") return this.prList(slug);
    if (args[0] === "api" && args[1].includes("/comments")) {
      if (this.restRateLimited.has(slug)) {
        return {
          timedOut: false,
          exitCode: 1,
          stdout:
            'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\n\r\n{"message":"API rate limit exceeded for user ID 1."}',
          stderr: "gh: API rate limit exceeded for user ID 1. (HTTP 403)",
        };
      }
      return this.comments(args, slug);
    }
    if (args[0] === "api" && args[1] === "graphql") {
      return args.some((a) => a.includes("headRefName: "))
        ? this.openPrs(args, slug)
        : this.prStatuses(args, this.renamed.get(slug) ?? slug);
    }
    return { timedOut: false, exitCode: 1, stdout: "", stderr: `unexpected gh call: ${args.join(" ")}` };
  };

  private slugOf(args: string[], cwd: string | undefined): string {
    if (args[0] === "repo" && !args[2].startsWith("--")) return args[2];
    const repoFlag = args.indexOf("--repo");
    if (repoFlag >= 0) return args[repoFlag + 1];
    const commentsPath = args[1]?.match(/^repos\/(.+)\/pulls\/\d+\/comments/);
    if (commentsPath) return this.resolveSlug(commentsPath[1], cwd);
    const field = (name: string): string => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
    // GitHub ignores the case of repo names.
    if (args[1] === "graphql") return `${field("owner")}/${field("name")}`.toLowerCase();
    return this.resolveSlug(undefined, cwd);
  }

  private resolveSlug(explicit: string | undefined, cwd: string | undefined): string {
    if (explicit && explicit !== "{owner}/{repo}") return explicit;
    return (cwd && this.repoByCwd.get(cwd)) ?? "";
  }

  private prList(slug: string): GhRunResult {
    const all = (this.prsBySlug.get(slug) ?? []).map((p) => ({ headRefName: p.branch, state: "OPEN" }));
    return { timedOut: false, exitCode: 0, stdout: JSON.stringify(all), stderr: "" };
  }

  private openPrs(args: string[], slug: string): GhRunResult {
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    const repository: Record<string, { nodes: unknown[] }> = {};
    for (const [, alias, branch] of query.matchAll(/(b\d+): pullRequests\(headRefName: "([^"]+)"/g)) {
      const pr = this.prsBySlug.get(slug)?.find((p) => p.branch === branch);
      repository[alias] = {
        nodes: pr
          ? [
              {
                number: pr.number,
                headRefName: pr.branch,
                state: "OPEN",
                isDraft: false,
                updatedAt: pr.updatedAt,
                url: `https://github.com/${slug}/pull/${pr.number}`,
                comments: { nodes: [] },
                commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
              },
            ]
          : [],
      };
    }
    return { timedOut: false, exitCode: 0, stdout: JSON.stringify({ data: { repository } }), stderr: "" };
  }

  private async prStatuses(args: string[], slug: string): Promise<GhRunResult> {
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    if (!query.includes("viewerDidAuthor")) await this.onStatusCall?.();
    const repository: Record<string, object | null> = {};
    let unresolved = false;
    for (const [, n] of query.matchAll(/pr(\d+):/g)) {
      if (this.unresolvable.has(`${slug}#${n}`)) {
        repository[`pr${n}`] = null;
        unresolved = true;
        continue;
      }
      const pr = this.prsBySlug.get(slug)?.find((p) => p.number === Number(n));
      repository[`pr${n}`] = {
        state: this.closedStates.get(`${slug}#${n}`) ?? "OPEN",
        isDraft: false,
        number: Number(n),
        url: `https://github.com/${slug}/pull/${n}`,
        updatedAt: pr?.updatedAt ?? "t0",
        reviewDecision: "APPROVED",
        comments: { nodes: [] },
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [PASSED_CHECK] } } } }] },
        headRefName: pr?.branch ?? "gone",
        createdAt: new Date(pr?.createdAt ?? 0).toISOString(),
        viewerDidAuthor: pr?.foreign !== true,
      };
    }
    return {
      timedOut: false,
      exitCode: unresolved ? 1 : 0,
      stdout: JSON.stringify({ data: { repository } }),
      stderr: unresolved ? "gh: Could not resolve to a PullRequest" : "",
    };
  }

  private comments(args: string[], slug: string): GhRunResult {
    const number = Number(args[1].match(/\/pulls\/(\d+)\//)?.[1]);
    const etag = this.etagFor(slug, number);
    const headerIdx = args.indexOf("--header");
    const ifNoneMatch = headerIdx >= 0 ? args[headerIdx + 1].replace(/^If-None-Match:\s*/, "") : null;
    if (ifNoneMatch === etag) {
      return { timedOut: false, exitCode: 1, stdout: "HTTP/2.0 304 Not Modified\r\n\r\n", stderr: "" };
    }
    return {
      timedOut: false,
      exitCode: 0,
      stdout: `HTTP/2.0 200 OK\r\nEtag: ${etag}\r\n\r\n[]`,
      stderr: "",
    };
  }
}

const tempDirs: string[] = [];

async function makeGitDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "webmux-pr-sync-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

interface TestProject {
  dir: string;
  slug: string;
  state: PrSyncState;
  gitDirs: Map<string, string>;
  getWorktreeGitDirs: () => Promise<Map<string, string>>;
}

async function makeProject(
  gh: FakeGh,
  name: string,
  prs: FakePr[],
  extraBranches: string[] = [],
): Promise<TestProject> {
  const dir = `/projects/${name}`;
  const slug = `org/${name}`;
  gh.addRepo(slug, prs, dir);
  const gitDirs = new Map<string, string>();
  for (const branch of [...prs.map((p) => p.branch), ...extraBranches]) {
    gitDirs.set(branch, await makeGitDir());
  }
  return { dir, slug, state: createPrSyncState(), gitDirs, getWorktreeGitDirs: async () => gitDirs };
}

function storedOpenPr(slug: string, repo: string, number: number): PrEntry {
  return {
    repo,
    number,
    state: "open",
    isDraft: true,
    reviewDecision: "none",
    url: `https://github.com/${slug}/pull/${number}`,
    updatedAt: "t0",
    ciStatus: "none",
    ciChecks: [],
    comments: [],
  };
}

function sync(project: TestProject, deps: PrSyncDeps, linked: TestProject[] = []): Promise<boolean> {
  const linkedRepos = linked.map((l) => ({ repo: l.slug, alias: l.slug.split("/")[1] }));
  return syncPrStatus(project.getWorktreeGitDirs, linkedRepos, project.dir, project.state, deps);
}

function makeDeps(gh: FakeGh, clock: { now: number } = { now: 0 }): PrSyncDeps {
  return {
    runGh: gh.run,
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    readGhStacks: async () => [],
  };
}

describe("syncPrStatus — review comment caches across projects", () => {
  it("does not refetch review comments when two projects sync alternately", async () => {
    const gh = new FakeGh();
    const deps = makeDeps(gh);
    const a = await makeProject(gh, "a", [{ number: 12, branch: "feat-a", updatedAt: "t1" }]);
    const b = await makeProject(gh, "b", [{ number: 7, branch: "feat-b", updatedAt: "t1" }]);

    for (let tick = 0; tick < 3; tick++) {
      await sync(a, deps);
      await sync(b, deps);
    }

    // One initial fetch per project; nothing changed afterwards, so no refetch.
    expect(gh.commentCalls()).toHaveLength(2);
  });

  it("revalidates with the right ETag for equal PR numbers in different repos", async () => {
    const gh = new FakeGh();
    const deps = makeDeps(gh);
    const a = await makeProject(gh, "a", [{ number: 12, branch: "feat", updatedAt: "t1" }]);
    const b = await makeProject(gh, "b", [{ number: 12, branch: "feat", updatedAt: "t1" }]);

    await sync(a, deps);
    await sync(b, deps);
    gh.setUpdatedAt(a.slug, 12, "t2");
    gh.setUpdatedAt(b.slug, 12, "t2");
    gh.calls.length = 0;
    await sync(a, deps);
    await sync(b, deps);

    const sentEtags = gh.commentCalls().map((c) => {
      const idx = c.args.indexOf("--header");
      return { path: c.args[1].split("?")[0], header: idx >= 0 ? c.args[idx + 1] : null };
    });
    expect(sentEtags).toEqual([
      { path: `repos/${a.slug}/pulls/12/comments`, header: `If-None-Match: ${gh.etagFor(a.slug, 12)}` },
      { path: `repos/${b.slug}/pulls/12/comments`, header: `If-None-Match: ${gh.etagFor(b.slug, 12)}` },
    ]);
  });
});

describe("syncPrStatus — open PRs of the worktrees", () => {
  it("asks each repo for the worktree branches only, resolving where it lives once", async () => {
    const gh = new FakeGh();
    const deps = makeDeps(gh);
    const lib = await makeProject(gh, "lib", [{ number: 3, branch: "feat", updatedAt: "t1" }]);
    const a = await makeProject(gh, "a", [{ number: 12, branch: "feat", updatedAt: "t1" }], ["no-pr"]);

    await sync(a, deps, [lib]);
    await sync(a, deps, [lib]);

    expect(gh.calls.filter((c) => c.args[0] === "repo").map((c) => c.args)).toEqual([
      ["repo", "view", "--json", "url"],
      ["repo", "view", "org/lib", "--json", "url"],
    ]);
    expect(gh.openPrsCalls()).toHaveLength(4);
    const query = gh.openPrsCalls()[0].args.find((arg) => arg.startsWith("query=")) ?? "";
    expect([...query.matchAll(/headRefName: "([^"]+)"/g)].map(([, branch]) => branch)).toEqual(["feat", "no-pr"]);
    expect(await readWorktreePrs(a.gitDirs.get("feat") ?? "")).toMatchObject([
      { repo: "", number: 12 },
      { repo: "lib", number: 3 },
    ]);
    expect(await readWorktreePrs(a.gitDirs.get("no-pr") ?? "")).toEqual([]);
  });

  it("reports a change only when a stored PR changed", async () => {
    const gh = new FakeGh();
    const deps = makeDeps(gh);
    const a = await makeProject(gh, "a", [{ number: 12, branch: "feat", updatedAt: "t1" }]);

    expect(await sync(a, deps)).toBe(true);
    expect(await sync(a, deps)).toBe(false);
    gh.setUpdatedAt(a.slug, 12, "t2");
    expect(await sync(a, deps)).toBe(true);
  });

  it("calls GitHub for nothing without a worktree", async () => {
    const gh = new FakeGh();
    await sync(await makeProject(gh, "a", []), makeDeps(gh));
    expect(gh.calls).toEqual([]);
  });
});

describe("syncPrStatus — failed PR queries", () => {
  it("keeps cached comments when a PR query fails", async () => {
    const gh = new FakeGh();
    const deps = makeDeps(gh);
    const a = await makeProject(gh, "a", [{ number: 12, branch: "feat", updatedAt: "t1" }]);

    await sync(a, deps);
    gh.failing.add(a.slug);
    await sync(a, deps);
    gh.failing.delete(a.slug);
    await sync(a, deps);

    expect(gh.commentCalls()).toHaveLength(1);
  });
});

describe("syncPrStatus — stale open PR refresh", () => {
  it("refreshes stale open PRs with one call per repo, not one per PR", async () => {
    const gh = new FakeGh();
    const deps = makeDeps(gh);
    const lib = await makeProject(gh, "lib", []);
    const branches = ["w1", "w2", "w3", "w4"];
    const a = await makeProject(gh, "a", [], branches);
    for (const [i, branch] of branches.entries()) {
      const gitDir = a.gitDirs.get(branch) ?? "";
      await updateWorktreePrs(gitDir, () => [storedOpenPr(a.slug, "", i + 1), storedOpenPr(lib.slug, "lib", i + 100)]);
      gh.closedStates.set(`${a.slug}#${i + 1}`, "MERGED");
    }

    await sync(a, deps, [lib]);

    expect(gh.calls.filter((c) => c.args[0] === "pr" && c.args[1] === "view")).toHaveLength(0);
    expect(gh.statusCalls()).toHaveLength(2);
    const stored = await Bun.file(join(a.gitDirs.get("w1") ?? "", "webmux", "prs.json")).json();
    expect(stored).toMatchObject([
      { number: 1, state: "merged", isDraft: false },
      { number: 100, state: "open", isDraft: false },
    ]);
  });
});

describe("syncPrStatus — rate-limit backoff", () => {
  it("does not fan out per worktree when the PR query is rate limited", async () => {
    const gh = new FakeGh();
    const deps = makeDeps(gh);
    const branches = ["w1", "w2", "w3"];
    const a = await makeProject(gh, "a", [], branches);
    for (const [i, branch] of branches.entries()) {
      await updateWorktreePrs(a.gitDirs.get(branch) ?? "", () => [storedOpenPr(a.slug, "", i + 1)]);
    }
    gh.rateLimited.add(a.slug);

    await sync(a, deps);

    expect(gh.calls).toHaveLength(1);
  });

  it("skips a rate-limited repo while backing off, then resumes and resets", async () => {
    const gh = new FakeGh();
    const clock = { now: 0 };
    const deps = makeDeps(gh, clock);
    const a = await makeProject(gh, "a", [{ number: 12, branch: "feat", updatedAt: "t1" }]);
    const listCalls = (): number => gh.openPrsCalls().length;
    await sync(a, deps);
    gh.setUpdatedAt(a.slug, 12, "t2");
    gh.calls.length = 0;

    gh.rateLimited.add(a.slug);
    await sync(a, deps); // rate limited: back off 10s
    expect(listCalls()).toBe(1);

    clock.now = 5_000;
    await sync(a, deps);
    expect(listCalls()).toBe(1);

    clock.now = 10_000;
    await sync(a, deps); // still rate limited: back off 20s
    expect(listCalls()).toBe(2);

    clock.now = 25_000;
    await sync(a, deps);
    expect(listCalls()).toBe(2);

    gh.rateLimited.delete(a.slug);
    clock.now = 30_000;
    await sync(a, deps); // succeeds: backoff reset
    expect(listCalls()).toBe(3);
    expect(gh.commentCalls()).toHaveLength(1);

    clock.now = 30_001;
    await sync(a, deps);
    expect(listCalls()).toBe(4);
  });

  it("skips the auto-remove PR state fetch while the repo is backing off", async () => {
    const gh = new FakeGh();
    const clock = { now: 0 };
    const deps = makeDeps(gh, clock);
    const a = await makeProject(gh, "a", [{ number: 12, branch: "feat", updatedAt: "t1" }]);

    gh.rateLimited.add(a.slug);
    expect(await fetchBranchPrStates([], a.dir, a.state, deps)).toBeNull();
    expect(await fetchBranchPrStates([], a.dir, a.state, deps)).toBeNull();
    expect(gh.calls).toHaveLength(1);

    gh.rateLimited.delete(a.slug);
    clock.now = 10_000;
    expect(await fetchBranchPrStates([], a.dir, a.state, deps)).toEqual(new Map([["feat", ["open"]]]));
  });
});

describe("syncPrStatus — separate GraphQL and REST backoff", () => {
  it("keeps growing the REST backoff while only review-comment calls are rate limited", async () => {
    const gh = new FakeGh();
    const clock = { now: 0 };
    const deps = makeDeps(gh, clock);
    const prs = Array.from({ length: 7 }, (_, i) => ({ number: i + 1, branch: `w${i + 1}`, updatedAt: "t1" }));
    const a = await makeProject(gh, "a", prs);
    const restBackoff = (): number | undefined => a.state.backoff.get(backoffKey("", "rest"))?.failures;
    const storedUpdatedAt = async (): Promise<string> => {
      const stored = await Bun.file(join(a.gitDirs.get("w1") ?? "", "webmux", "prs.json")).json();
      return stored[0].updatedAt;
    };

    await sync(a, deps);
    expect(gh.commentCalls()).toHaveLength(7);

    gh.restRateLimited.add(a.slug);
    gh.setAllUpdatedAt(a.slug, "t2");
    gh.calls.length = 0;
    await sync(a, deps);
    // The first rate-limited response stops the round: only the calls already in
    // flight (concurrency 5) are made.
    expect(gh.commentCalls()).toHaveLength(5);
    expect(restBackoff()).toBe(1);

    for (const [now, expectedFailures, expectedCalls] of [
      [5_000, 1, 0],
      [10_000, 2, 5],
      [25_000, 2, 0],
      [30_000, 3, 5],
      [60_000, 3, 0],
    ] as const) {
      clock.now = now;
      gh.setAllUpdatedAt(a.slug, `t${now}`);
      gh.calls.length = 0;
      await sync(a, deps);
      expect(gh.commentCalls()).toHaveLength(expectedCalls);
      expect(restBackoff()).toBe(expectedFailures);
      // The GraphQL query still runs and PR state keeps updating.
      expect(gh.openPrsCalls()).toHaveLength(1);
      expect(await storedUpdatedAt()).toBe(`t${now}`);
    }
    expect(a.state.backoff.has(backoffKey("", "graphql"))).toBe(false);

    gh.restRateLimited.delete(a.slug);
    clock.now = 70_000;
    gh.calls.length = 0;
    await sync(a, deps);
    expect(gh.commentCalls()).toHaveLength(7);
    expect(restBackoff()).toBeUndefined();
  });

  it("backs off a rate-limited linked repo while the project repo keeps syncing", async () => {
    const gh = new FakeGh();
    const clock = { now: 0 };
    const deps = makeDeps(gh, clock);
    const lib = await makeProject(gh, "lib", [{ number: 3, branch: "lib-feat", updatedAt: "t1" }]);
    const a = await makeProject(gh, "a", [{ number: 12, branch: "feat", updatedAt: "t1" }]);
    gh.rateLimited.add(lib.slug);

    await sync(a, deps, [lib]);
    clock.now = 5_000;
    gh.calls.length = 0;
    await sync(a, deps, [lib]);

    expect(gh.openPrsCalls()).toHaveLength(1);
    expect(gh.openPrsCalls()[0].args).toContain("name=a");
    expect(a.state.backoff.has(backoffKey("lib", "graphql"))).toBe(true);
    expect(a.state.backoff.has(backoffKey("", "graphql"))).toBe(false);
    const stored = await Bun.file(join(a.gitDirs.get("feat") ?? "", "webmux", "prs.json")).json();
    expect(stored).toMatchObject([{ number: 12, state: "open" }]);
  });
});

describe("syncPrStatus — partial GraphQL stale refresh", () => {
  it("applies partial data when the batch exits 1 because one PR does not resolve", async () => {
    const gh = new FakeGh();
    const deps = makeDeps(gh);
    const a = await makeProject(gh, "a", [], ["w1"]);
    await updateWorktreePrs(a.gitDirs.get("w1") ?? "", () => [
      storedOpenPr(a.slug, "", 1),
      storedOpenPr(a.slug, "", 2),
    ]);
    gh.closedStates.set(`${a.slug}#1`, "MERGED");
    gh.unresolvable.add(`${a.slug}#2`);

    await sync(a, deps);

    expect(gh.statusCalls()).toHaveLength(1);
    const stored = await Bun.file(join(a.gitDirs.get("w1") ?? "", "webmux", "prs.json")).json();
    expect(stored).toMatchObject([
      { number: 1, state: "merged", isDraft: false },
      { number: 2, state: "open", isDraft: true },
    ]);
    expect(a.state.backoff.size).toBe(0);
  });
});

const prUrl = (slug: string, number: number): string => `https://github.com/${slug}/pull/${number}`;

describe("linkOpenedPrs", () => {
  const NOW = 60 * 60_000;

  /** Reports URLs printed by a command run in the worktree of `branch`, started at `startedAt`. */
  async function link(
    project: TestProject,
    deps: PrSyncDeps,
    urls: string[],
    { branch = "feat", startedAt, linked = [] }: { branch?: string; startedAt?: number; linked?: TestProject[] } = {},
  ): Promise<string[]> {
    const opened = await linkOpenedPrs(
      { gitDir: project.gitDirs.get(branch) ?? "", urls, startedAt },
      {
        worktreeGitDirs: project.gitDirs,
        linkedRepos: linked.map((l) => ({ repo: l.slug, alias: l.slug.split("/")[1] })),
        projectDir: project.dir,
        state: project.state,
      },
      deps,
    );
    return opened.map((pr) => pr.url);
  }

  const stored = (project: TestProject, branch = "feat"): Promise<PrEntry[]> =>
    readWorktreePrs(project.gitDirs.get(branch) ?? "");

  it("links every PR one command opened, in any repo, labelled by where it lives", async () => {
    const gh = new FakeGh();
    const pr = (number: number): FakePr => ({ number, branch: `tmp-${number}`, updatedAt: "t1", createdAt: NOW });
    const a = await makeProject(gh, "a", [], ["feat"]);
    gh.addRepo(a.slug, [pr(1)], a.dir);
    const lib = await makeProject(gh, "lib", [pr(2)]);
    gh.addRepo("org/other", [pr(3), pr(4)]);
    const urls = [prUrl("Org/A", 1), prUrl(lib.slug, 2), prUrl("org/other", 3), prUrl("org/other", 4)];

    expect(await link(a, makeDeps(gh, { now: NOW }), [...urls, urls[0]], { linked: [lib] })).toEqual(urls);

    expect(await stored(a)).toMatchObject([
      { repo: "", number: 1, branch: "tmp-1", state: "open" },
      { repo: "lib", number: 2, branch: "tmp-2" },
      { repo: "org/other", number: 3, branch: "tmp-3" },
      { repo: "org/other", number: 4, branch: "tmp-4" },
    ]);
    expect(gh.originCalls()).toHaveLength(3);
  });

  it("ignores PRs opened before the command, by someone else, or that do not exist", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [], ["feat"]);
    gh.addRepo("org/other", [
      { number: 1, branch: "old", updatedAt: "t1", createdAt: NOW - 60_000 },
      { number: 2, branch: "theirs", updatedAt: "t1", createdAt: NOW, foreign: true },
    ]);
    gh.unresolvable.add("org/other#3");
    const urls = [1, 2, 3].map((n) => prUrl("org/other", n));

    expect(await link(a, makeDeps(gh, { now: NOW }), urls, { startedAt: NOW })).toEqual([]);
    expect(await stored(a)).toEqual([]);
  });

  it("accepts PRs from the last ten minutes when the command's start is unknown", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [], ["feat"]);
    gh.addRepo("org/other", [
      { number: 1, branch: "recent", updatedAt: "t1", createdAt: NOW - 9 * 60_000 },
      { number: 2, branch: "old", updatedAt: "t1", createdAt: NOW - 11 * 60_000 },
    ]);
    const urls = [prUrl("org/other", 1), prUrl("org/other", 2)];
    expect(await link(a, makeDeps(gh, { now: NOW }), urls)).toEqual([urls[0]]);
  });

  it("leaves the PR of a branch checked out in another worktree to that worktree", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [{ number: 7, branch: "theirs", updatedAt: "t1", createdAt: NOW }], ["feat"]);
    const deps = makeDeps(gh, { now: NOW });

    expect(await link(a, deps, [prUrl(a.slug, 7)])).toEqual([]);
    expect(await stored(a)).toEqual([]);
    expect(await link(a, deps, [prUrl(a.slug, 7)], { branch: "theirs" })).toEqual([prUrl(a.slug, 7)]);
  });

  it("reports a PR once, even one the sync stored first, and looks it up once", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [{ number: 7, branch: "feat", updatedAt: "t1", createdAt: NOW }]);
    const deps = makeDeps(gh, { now: NOW });
    await sync(a, deps);

    expect(await link(a, deps, [prUrl(a.slug, 7)])).toEqual([prUrl(a.slug, 7)]);
    expect(await link(a, deps, [prUrl(a.slug, 7)])).toEqual([]);

    expect(await stored(a)).toHaveLength(1);
    expect(gh.originCalls()).toHaveLength(1);
  });

  it("leaves a linked repo's PR to the worktree of its branch too", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [], ["feat", "theirs"]);
    const lib = await makeProject(gh, "lib", [{ number: 7, branch: "theirs", updatedAt: "t1", createdAt: NOW }]);
    expect(await link(a, makeDeps(gh, { now: NOW }), [prUrl(lib.slug, 7)], { linked: [lib] })).toEqual([]);
  });

  it("does not wait for a repo that does not exist, and keeps the last PRs of a long list", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [], ["feat"]);
    gh.missing.add("o/r");
    gh.addRepo("org/other", [{ number: 5, branch: "x", updatedAt: "t1", createdAt: NOW }]);
    const clock = { now: NOW };
    const urls = Array.from({ length: 30 }, (_, i) => prUrl("o/r", i + 1));

    expect(await link(a, makeDeps(gh, clock), [...urls, prUrl("org/other", 5)])).toEqual([prUrl("org/other", 5)]);
    expect(clock.now).toBe(NOW);
  });

  it("asks again when GitHub fails or limits the rate, and gives up after a while", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [], ["feat"]);
    gh.addRepo(
      "org/other",
      [1, 2].map((number) => ({ number, branch: "x", updatedAt: "t1", createdAt: NOW })),
    );
    const clock = { now: NOW };
    const deps = makeDeps(gh, clock);
    gh.rateLimited.add("org/other");
    const recovering: PrSyncDeps = {
      ...deps,
      sleep: async (ms) => {
        gh.rateLimited.delete("org/other");
        await deps.sleep(ms);
      },
    };
    expect(await link(a, recovering, [prUrl("org/other", 1)])).toEqual([prUrl("org/other", 1)]);

    gh.failing.add("org/other");
    gh.calls.length = 0;
    expect(await link(a, deps, [prUrl("org/other", 2)], { startedAt: NOW })).toEqual([]);
    expect(gh.originCalls()).toHaveLength(2);
  });
});

describe("syncPrStatus — PRs opened from a worktree", () => {
  const add = async (gitDir: string, slug: string, number: number): Promise<void> => {
    await updateWorktreePrs(gitDir, (current) => [storedOpenPr(slug, slug, number), ...current]);
  };

  it("keeps a PR linked while the stored ones are being refreshed", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [], ["feat"]);
    const gitDir = a.gitDirs.get("feat") ?? "";
    await add(gitDir, "org/other", 199);
    gh.onStatusCall = () => add(gitDir, "org/other", 200);

    await sync(a, makeDeps(gh));

    expect((await readWorktreePrs(gitDir)).map((pr) => pr.number)).toEqual([200, 199]);
  });

  it("keeps every PR when they are linked at the same time", async () => {
    const gitDir = await makeGitDir();
    await Promise.all([1, 2, 3].map((n) => add(gitDir, "org/other", n)));
    expect((await readWorktreePrs(gitDir)).map((pr) => pr.number)).toEqual([3, 2, 1]);
  });

  it("keeps and refreshes them next to the branch's own PR, which comes first", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [{ number: 289, branch: "feat", updatedAt: "t1" }]);
    gh.addRepo("org/other", [{ number: 198, branch: "elsewhere", updatedAt: "t1" }]);
    gh.closedStates.set("org/other#198", "MERGED");
    const gitDir = a.gitDirs.get("feat") ?? "";
    await add(gitDir, "org/other", 198);

    await sync(a, makeDeps(gh));

    expect(await readWorktreePrs(gitDir)).toMatchObject([
      { repo: "", number: 289, branch: "feat", state: "open" },
      { repo: "org/other", number: 198, branch: "elsewhere", state: "merged" },
    ]);
  });

  it("reads their CI, review and comments, asking for comments again only after an update", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [], ["feat"]);
    gh.addRepo("org/other", [{ number: 5, branch: "elsewhere", updatedAt: "t1" }]);
    const gitDir = a.gitDirs.get("feat") ?? "";
    await add(gitDir, "org/other", 5);

    await sync(a, makeDeps(gh));
    await sync(a, makeDeps(gh));

    expect(await readWorktreePrs(gitDir)).toMatchObject([
      { repo: "org/other", ciStatus: "success", ciChecks: [{ name: "test" }], reviewDecision: "approved" },
    ]);
    expect(gh.commentCalls().map((c) => c.args[1])).toEqual(["repos/org/other/pulls/5/comments?per_page=100"]);
  });

  it("follows a renamed repo without showing its PR twice", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [{ number: 5, branch: "feat", updatedAt: "t1" }]);
    gh.renamed.set("org/old", a.slug);
    gh.closedStates.set(`${a.slug}#6`, "MERGED");
    const gitDir = a.gitDirs.get("feat") ?? "";
    await add(gitDir, "org/old", 6);
    await add(gitDir, "org/old", 5);

    await sync(a, makeDeps(gh));

    expect((await readWorktreePrs(gitDir)).map((pr) => [pr.url, pr.state])).toEqual([
      [prUrl(a.slug, 5), "open"],
      [prUrl(a.slug, 6), "merged"],
    ]);
  });

  it("lists a PR once when a linked repo is the project's own", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [{ number: 5, branch: "feat", updatedAt: "t1" }]);
    await sync(a, makeDeps(gh), [a]);
    expect(await readWorktreePrs(a.gitDirs.get("feat") ?? "")).toMatchObject([{ repo: "", number: 5 }]);
  });

  it("corrects entries stored without a branch or under the wrong repo, once", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [], ["feat"]);
    gh.addRepo("org/other", [{ number: 5, branch: "elsewhere", updatedAt: "t1" }]);
    gh.closedStates.set("org/other#5", "MERGED");
    const gitDir = a.gitDirs.get("feat") ?? "";
    await updateWorktreePrs(gitDir, () => [{ ...storedOpenPr("org/other", "", 5), state: "merged" }]);

    await sync(a, makeDeps(gh));
    await sync(a, makeDeps(gh));

    expect(await readWorktreePrs(gitDir)).toMatchObject([{ repo: "org/other", branch: "elsewhere", state: "merged" }]);
    expect(gh.statusCalls()).toHaveLength(1);
  });
});

describe("hasMergedBranchPr", () => {
  const merged: PrEntry = { ...storedOpenPr("org/a", "", 1), state: "merged", branch: "feat" };

  it("accepts a merged PR of the branch in the project repo", () => {
    expect(hasMergedBranchPr([merged], "feat")).toBe(true);
  });

  it("follows the last PR of a reused branch", () => {
    expect(hasMergedBranchPr([{ ...merged, number: 2, state: "open" }, merged], "feat")).toBe(false);
    expect(hasMergedBranchPr([{ ...merged, number: 2, state: "closed" }, merged], "feat")).toBe(false);
    expect(
      hasMergedBranchPr(
        [
          { ...merged, number: 2 },
          { ...merged, state: "closed" },
        ],
        "feat",
      ),
    ).toBe(true);
  });

  it.each<[string, Partial<PrEntry>]>([
    ["another repo", { repo: "org/other" }],
    ["a linked repo", { repo: "lib" }],
    ["another branch", { branch: "other" }],
    ["an unknown branch", { branch: undefined }],
    ["an open PR", { state: "open" }],
  ])("rejects a PR of %s", (_, overrides) => {
    expect(hasMergedBranchPr([{ ...merged, ...overrides }], "feat")).toBe(false);
  });
});

describe("syncPrStatus — gh stacks", () => {
  it("attaches the whole stack, reading a merged layer once", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [
      { number: 2, branch: "mid", updatedAt: "t1" },
      { number: 3, branch: "top", updatedAt: "t1" },
    ]);
    gh.closedStates.set(`${a.slug}#1`, "MERGED");
    const deps: PrSyncDeps = {
      ...makeDeps(gh),
      readGhStacks: async () => [
        {
          number: 40,
          branches: [
            { branch: "base", pr: { number: 1, url: prUrl(a.slug, 1) } },
            { branch: "mid", pr: { number: 2, url: prUrl(a.slug, 2) } },
            { branch: "top", pr: { number: 3, url: prUrl(a.slug, 3) } },
          ],
        },
      ],
    };

    await sync(a, deps);
    await sync(a, deps);

    expect(gh.statusCalls()).toHaveLength(1);
    const [top] = await readWorktreePrs(a.gitDirs.get("top") ?? "");
    expect(top.stack?.number).toBe(40);
    expect(top.stack?.layers.map((l) => [l.number, l.branch, l.state])).toEqual([
      [1, "base", "merged"],
      [2, "mid", "open"],
      [3, "top", "open"],
    ]);
  });

  it("shows the state of an open layer that has no worktree", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [{ number: 3, branch: "top", updatedAt: "t1" }]);
    gh.addRepo(
      a.slug,
      [
        { number: 2, branch: "base", updatedAt: "t1" },
        { number: 3, branch: "top", updatedAt: "t1" },
      ],
      a.dir,
    );
    const layer = (number: number, branch: string): { branch: string; pr: { number: number; url: string } } => ({
      branch,
      pr: { number, url: `https://github.com/${a.slug}/pull/${number}` },
    });
    await sync(a, {
      ...makeDeps(gh),
      readGhStacks: async () => [
        { number: 40, branches: [layer(2, "base"), layer(3, "top")] },
        { number: 41, branches: [layer(8, "unrelated"), layer(9, "unrelated-top")] },
      ],
    });

    // The layer came with the open PRs: nothing left to look up, and other stacks were left out.
    expect(gh.statusCalls()).toHaveLength(0);
    expect(gh.openPrsCalls()[0].args.join(" ")).not.toContain("unrelated");
    const [top] = await readWorktreePrs(a.gitDirs.get("top") ?? "");
    expect(top.stack?.layers.map((l) => l.number)).toEqual([2, 3]);
  });

  it("keeps the stack of linked PRs current when their branches are not checked out", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [], ["feat"]);
    const layers: FakePr[] = [
      { number: 2, branch: "base", updatedAt: "t1" },
      { number: 3, branch: "top", updatedAt: "t1" },
    ];
    gh.addRepo(a.slug, layers, a.dir);
    const gitDir = a.gitDirs.get("feat") ?? "";
    await updateWorktreePrs(gitDir, () => layers.map(({ number }) => storedOpenPr(a.slug, "", number)));
    let stacks = [
      {
        number: 40,
        branches: layers.map(({ number, branch }) => ({ branch, pr: { number, url: prUrl(a.slug, number) } })),
      },
    ];
    const clock = { now: 0 };
    const deps: PrSyncDeps = { ...makeDeps(gh, clock), readGhStacks: async () => stacks };
    const shownStacks = async (): Promise<(string[] | undefined)[]> => {
      await sync(a, deps);
      return (await readWorktreePrs(gitDir)).map((pr) => pr.stack?.layers.map((l) => `${l.number} ${l.state}`));
    };

    const open = ["2 open", "3 open"];
    expect(await shownStacks()).toEqual([open, open]);

    gh.addRepo(a.slug, [layers[1]], a.dir);
    gh.closedStates.set(`${a.slug}#2`, "MERGED");
    const halfMerged = ["2 merged", "3 open"];
    expect(await shownStacks()).toEqual([halfMerged, halfMerged]);

    // PR 2 is final and no longer read, but its stack still follows PR 3.
    gh.addRepo(a.slug, [], a.dir);
    gh.closedStates.set(`${a.slug}#3`, "CLOSED");
    const done = ["2 merged", "3 closed"];
    expect(await shownStacks()).toEqual([done, done]);

    gh.rateLimited.add(a.slug);
    expect(await shownStacks()).toEqual([done, done]);

    gh.rateLimited.clear();
    clock.now += 60_000;
    stacks = [];
    expect(await shownStacks()).toEqual([undefined, undefined]);
  });

  it("leaves PRs outside any stack without one", async () => {
    const gh = new FakeGh();
    const a = await makeProject(gh, "a", [{ number: 5, branch: "solo", updatedAt: "t1" }]);

    await sync(a, makeDeps(gh));

    const [solo] = await readWorktreePrs(a.gitDirs.get("solo") ?? "");
    expect(solo.stack).toBeUndefined();
    expect(gh.statusCalls()).toHaveLength(0);
  });
});
