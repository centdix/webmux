import { describe, expect, it } from "bun:test";
import type { BunRequest } from "bun";
import { projectApiPaths } from "@webmux/api-contract";
import type { GitForkPoint } from "../adapters/git";
import type { TmuxPaneGateway } from "../adapters/tmux";
import type { RouteHandler } from "../api-route";
import type { WindowPane } from "../domain/worktree-panes";
import type { ProjectContext } from "../project-context";
import { createWorktreeResourceRoutes } from "../routes/worktree-resource-routes";
import { WorktreeBusyGuards } from "../services/worktree-busy-guards";

const agentPane: WindowPane = {
  paneId: "%0",
  windowId: "@1",
  index: 0,
  left: 0,
  top: 0,
  width: 140,
  height: 40,
  label: "agent",
  command: null,
  dead: false,
  exitStatus: null,
  pid: 100,
};

/** Resource routes of a project whose only worktree, wt-a, is still being created. */
function makeRoutes(): { routes: ReturnType<typeof createWorktreeResourceRoutes>; tmuxCalls: string[] } {
  const tmuxCalls: string[] = [];
  const tmux: Partial<TmuxPaneGateway> = {
    listPanes: async () => [{ ...agentPane }],
    capturePane: async () => "hello\n",
    listBufferNames: async () => [],
    splitIdlePane: async () => {
      tmuxCalls.push("split");
      return "%1";
    },
    killPane: async () => {
      tmuxCalls.push("kill");
    },
  };
  const ctx = {
    projectDir: "/repo",
    prefix: "repo",
    port: 5111,
    config: { profiles: {} },
    tmux,
    git: { resolveWorktreeGitDir: async () => "/repo/.git/worktrees/a" },
    busyGuards: new WorktreeBusyGuards((worktreeId) => worktreeId === "wt-a"),
    projectRuntime: {
      getWorktree: (worktreeId: string) =>
        worktreeId === "wt-a"
          ? { worktreeId, branch: "feature/a", path: "/wt/a", profile: null, agent: { runtime: "host" } }
          : null,
    },
    reconciliationService: { reconcile: async () => {} },
  } as unknown as ProjectContext;
  return { routes: createWorktreeResourceRoutes(ctx), tmuxCalls };
}

async function call(
  routes: ReturnType<typeof createWorktreeResourceRoutes>,
  path: string,
  method: string,
  params: Record<string, string>,
  init: RequestInit = {},
): Promise<Response> {
  const handler = (routes[path] as Record<string, RouteHandler>)[method];
  const req: BunRequest = Object.assign(new Request("http://localhost/api/test", { method, ...init }), {
    params,
    cookies: new Bun.CookieMap(),
    clone: (): BunRequest => req,
  });
  const res = await handler(req, undefined as never);
  if (!res) throw new Error("no response");
  return res;
}

describe("worktree pane routes", () => {
  it("answers 409 to add and rm while the worktree is busy, before touching tmux", async () => {
    const { routes, tmuxCalls } = makeRoutes();
    const add = await call(
      routes,
      projectApiPaths.worktreePanes,
      "POST",
      { id: "wt-a" },
      {
        body: JSON.stringify({ label: "web", command: "bun run dev" }),
        headers: { "content-type": "application/json" },
      },
    );
    expect(add.status).toBe(409);
    expect(await add.json()).toEqual({ error: "Worktree is being created: feature/a" });

    const rm = await call(routes, projectApiPaths.deleteWorktreePane, "DELETE", { id: "wt-a", label: "web" });
    expect(rm.status).toBe(409);
    expect(tmuxCalls).toEqual([]);
  });

  it("still lists and reads the panes of a busy worktree", async () => {
    const { routes } = makeRoutes();
    const ls = await call(routes, projectApiPaths.worktreePanes, "GET", { id: "wt-a" });
    expect(ls.status).toBe(200);
    const read = await call(routes, projectApiPaths.fetchWorktreePaneOutput, "GET", { id: "wt-a", label: "agent" });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ label: "agent", lines: ["hello"] });
  });
});

describe("worktree diff route", () => {
  function makeDiffRoutes(forkPoints: Record<string, GitForkPoint>): ReturnType<typeof createWorktreeResourceRoutes> {
    const ctx = {
      projectDir: "/repo",
      prefix: "repo",
      config: { profiles: {}, workspace: { mainBranch: "main" } },
      git: {
        readDiff: async (_cwd: string, from: string) => ({ diff: `since ${from}`, truncated: false }),
        findForkPoint: async (_cwd: string, branch: string) => forkPoints[branch] ?? null,
        readStatus: async () => "",
        listUnpushedCommits: async () => [],
      },
      busyGuards: new WorktreeBusyGuards(() => false),
      projectRuntime: {
        getWorktree: (worktreeId: string) => ({
          worktreeId,
          branch: "feature/a",
          baseBranch: "parent",
          path: "/wt/a",
          profile: null,
          agent: { runtime: "host" },
        }),
      },
      reconciliationService: { reconcile: async () => {} },
    } as unknown as ProjectContext;
    return createWorktreeResourceRoutes(ctx);
  }

  async function branchDiff(forkPoints: Record<string, GitForkPoint>): Promise<unknown> {
    const res = await call(makeDiffRoutes(forkPoints), projectApiPaths.fetchWorktreeDiff, "GET", { id: "wt-a" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ uncommitted: "since HEAD", uncommittedTruncated: false });
    return body.branchDiff;
  }

  const main: GitForkPoint = { base: "origin/main", commit: "m1", commitCount: 3 };

  it("compares with the recorded base, else the main branch", async () => {
    const parent: GitForkPoint = { base: "parent", commit: "p1", commitCount: 1 };
    expect(await branchDiff({ parent, main })).toEqual({ base: "parent", diff: "since p1", truncated: false });
    expect(await branchDiff({ main })).toEqual({ base: "origin/main", diff: "since m1", truncated: false });
  });

  it("has no branch diff when nothing is committed or no base is found", async () => {
    expect(await branchDiff({ main: { ...main, commitCount: 0 } })).toBeNull();
    expect(await branchDiff({})).toBeNull();
  });
});
