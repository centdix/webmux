import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorktreePrs } from "../adapters/fs";
import { NotificationService, type NotificationEvent } from "../services/notification-service";
import { createPrSyncState, type GhRunner } from "../services/pr-service";
import { ProjectRuntime } from "../services/project-runtime";
import { applyRuntimeEvent, publishRuntimeEvent, reportOpenedPrs } from "../services/runtime-event-service";

describe("applyRuntimeEvent", () => {
  it("applies the event to a known worktree without reconciling", async () => {
    const projectRuntime = new ProjectRuntime();
    projectRuntime.upsertWorktree({ worktreeId: "wt-1", managed: true, branch: "feat", path: "/tmp/wt" });
    let reconciles = 0;

    const result = await applyRuntimeEvent(
      { projectRuntime, reconcile: async () => void reconciles++ },
      { type: "agent_stopped", worktreeId: "wt-1" },
    );

    expect(result.ok && result.data.agent.lifecycle).toBe("stopped");
    expect(reconciles).toBe(0);
  });

  it("reconciles once to find a worktree created since the last reconcile", async () => {
    const projectRuntime = new ProjectRuntime();
    let reconciles = 0;

    const result = await applyRuntimeEvent(
      {
        projectRuntime,
        reconcile: async () => {
          reconciles++;
          projectRuntime.upsertWorktree({ worktreeId: "wt-new", managed: true, branch: "feat", path: "/tmp/wt" });
        },
      },
      { type: "agent_stopped", worktreeId: "wt-new" },
    );

    expect(result.ok && result.data.branch).toBe("feat");
    expect(reconciles).toBe(1);
  });

  it("answers 404 when the worktree is still unknown after reconciling", async () => {
    const result = await applyRuntimeEvent(
      { projectRuntime: new ProjectRuntime(), reconcile: async () => {} },
      { type: "agent_stopped", worktreeId: "wt-gone" },
    );

    if (result.ok) throw new Error("expected the event to be rejected");
    expect(result.response.status).toBe(404);
    expect(await result.response.json()).toEqual({ error: "Unknown worktree id: wt-gone" });
  });
});

describe("publishRuntimeEvent", () => {
  it("signals the dashboards when the agent's status changes, not on every event", async () => {
    const projectRuntime = new ProjectRuntime();
    projectRuntime.upsertWorktree({ worktreeId: "wt-1", managed: true, branch: "feat", path: "/tmp/wt" });
    const runtimeNotifications = new NotificationService("p");
    const events: Array<NotificationEvent["event"]> = [];
    runtimeNotifications.subscribe(({ event }) => events.push(event));
    const deps = {
      projectDir: "/projects/a",
      projectRuntime,
      reconcile: async () => {},
      resolveWorktreeGitDir: async () => "/tmp/wt/.git",
      linkedRepos: [],
      prSyncState: createPrSyncState(),
      listWorktreeGitDirs: async () => new Map<string, string>(),
      runtimeNotifications,
    };
    const running = { worktreeId: "wt-1", type: "agent_status_changed", lifecycle: "running" } as const;

    await publishRuntimeEvent(deps, running);
    await publishRuntimeEvent(deps, running);
    await publishRuntimeEvent(deps, { worktreeId: "wt-1", type: "agent_stopped" });

    expect(events).toEqual(["worktrees_changed", "worktrees_changed", "notification"]);
  });
});

describe("reportOpenedPrs", () => {
  let gitDir = "";
  afterEach(() => rm(gitDir, { recursive: true, force: true }));

  it("links and notifies about each PR a command opened, once, and stays silent about the others", async () => {
    gitDir = await mkdtemp(join(tmpdir(), "webmux-runtime-event-"));
    const now = Date.parse("2026-12-23T21:48:27Z");
    const createdAt: Record<string, string> = {
      pr1: "2026-12-23T10:00:00Z",
      pr2: "2026-12-23T21:47:07Z",
      pr3: "2026-12-23T21:47:11Z",
    };
    const runGh: GhRunner = async (args) => {
      const query = args.find((arg) => arg.startsWith("query=")) ?? "";
      const prs = [...query.matchAll(/(pr\d+): pullRequest/g)].map(([, alias]) => [
        alias,
        { createdAt: createdAt[alias], viewerDidAuthor: true, headRefName: alias, state: "OPEN", isDraft: false },
      ]);
      const stdout =
        args[0] === "repo"
          ? '{"url":"https://github.com/org/a"}'
          : JSON.stringify({ data: { repository: Object.fromEntries(prs) } });
      return { timedOut: false, exitCode: 0, stdout, stderr: "" };
    };
    const notifications = new NotificationService("p");
    const deps = {
      projectDir: "/projects/a",
      projectRuntime: new ProjectRuntime(),
      reconcile: async () => {},
      resolveWorktreeGitDir: async () => gitDir,
      linkedRepos: [],
      prSyncState: createPrSyncState(),
      listWorktreeGitDirs: async () => new Map([["feat", gitDir]]),
      runtimeNotifications: notifications,
    };
    const worktree = { path: "/w/feat", worktreeId: "wt", branch: "feat" };
    const urls = [1, 2, 3].map((n) => `https://github.com/org/other/pull/${n}`);
    const event = { worktreeId: "wt", type: "pr_urls_printed" as const, urls, startedAt: now - 90_000 };
    const prDeps = { runGh, now: () => now, sleep: async () => {}, readGhStacks: async () => [] };

    await reportOpenedPrs(deps, worktree, event, prDeps);
    await reportOpenedPrs(deps, worktree, event, prDeps);

    expect(notifications.list()).toMatchObject([
      { type: "pr_opened", branch: "feat", message: "PR org/other#2 opened on pr2", url: urls[1] },
      { type: "pr_opened", branch: "feat", message: "PR org/other#3 opened on pr3", url: urls[2] },
    ]);
    expect((await readWorktreePrs(gitDir)).map((pr) => pr.number)).toEqual([2, 3]);
  });
});
