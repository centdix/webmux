import { describe, expect, it } from "bun:test";
import type { CreatingWorktreeState, PendingWorktreeCreationState, PrEntry, WorktreeSnapshot } from "../domain/model";
import { NotificationService } from "../services/notification-service";
import { ProjectRuntime } from "../services/project-runtime";
import { buildProjectSnapshot } from "../services/snapshot-service";

describe("buildProjectSnapshot", () => {
  it("projects runtime worktrees into frontend-facing snapshot state", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "wt_search",
      managed: true,
      branch: "feature/search",
      label: "Search ranking",
      baseBranch: "main",
      path: "/repo/__worktrees/feature-search",
      profile: "default",
      agentName: "claude",
      runtime: "host",
    });
    runtime.setGitState("wt_search", {
      dirty: true,
      aheadCount: 1,
    });
    runtime.setSessionState("wt_search", {
      exists: true,
      sessionName: "wm-project-12345678",
      paneCount: 2,
    });
    runtime.setServices("wt_search", [{ name: "frontend", port: 3010, running: true, url: "http://127.0.0.1:3010" }]);
    runtime.setPrs("wt_search", [
      {
        repo: "org/repo",
        number: 77,
        state: "open",
        isDraft: false,
        reviewDecision: "none",
        url: "https://github.com/org/repo/pull/77",
        updatedAt: "2026-03-06T10:02:00.000Z",
        ciStatus: "pending",
        ciChecks: [
          {
            name: "build",
            status: "pending",
            url: "https://github.com/org/repo/actions/runs/123",
            jobId: 123,
          },
        ],
        comments: [
          {
            type: "comment",
            author: "reviewer",
            body: "Needs changes",
            createdAt: "2026-03-06T10:03:00.000Z",
          },
        ],
      },
    ]);
    runtime.applyEvent(
      { worktreeId: "wt_search", type: "agent_status_changed", lifecycle: "running" },
      () => new Date("2026-03-06T10:00:00.000Z"),
    );

    const notifications = new NotificationService("webmux");
    notifications.notify({
      worktreeId: "wt_search",
      branch: "feature/search",
      type: "pr_opened",
      message: "PR opened on feature/search",
      url: "https://github.com/org/repo/pull/123",
    });

    const snapshot = buildProjectSnapshot({
      projectName: "Project",
      mainBranch: "main",
      runtime,
      creatingWorktrees: [
        {
          worktreeId: "wt_search",
          branch: "feature/search",
          path: "/repo/__worktrees/feature-search",
          profile: "default",
          agentName: "claude",
          phase: "starting_session",
        },
      ],
      notifications: notifications.list(),
      findLinearIssue: (branch) =>
        branch === "feature/search"
          ? {
              identifier: "ENG-123",
              url: "https://linear.app/acme/issue/ENG-123",
              state: {
                name: "In Progress",
                color: "#f59e0b",
                type: "started",
              },
            }
          : null,
      findAgentLabel: (agentId) => (agentId === "claude" ? "Claude" : agentId),
      now: () => new Date("2026-03-06T10:05:00.000Z"),
    });

    expect(snapshot.project).toEqual({
      name: "Project",
      mainBranch: "main",
    });
    expect(snapshot.worktrees).toEqual([
      {
        id: "wt_search",
        managed: true,
        branch: "feature/search",
        label: "Search ranking",
        baseBranch: "main",
        path: "/repo/__worktrees/feature-search",
        dir: "/repo/__worktrees/feature-search",
        archived: false,
        profile: "default",
        agentName: "claude",
        agentLabel: "Claude",
        agentTerminalStale: false,
        agentMode: null,
        agentWaiting: false,
        mux: true,
        dirty: true,
        unpushed: true,
        paneCount: 2,
        status: "creating",
        elapsed: "5m",
        services: [{ name: "frontend", port: 3010, running: true, url: "http://127.0.0.1:3010" }],
        prs: [
          {
            repo: "org/repo",
            number: 77,
            state: "open",
            isDraft: false,
            reviewDecision: "none",
            url: "https://github.com/org/repo/pull/77",
            updatedAt: "2026-03-06T10:02:00.000Z",
            ciStatus: "pending",
            ciChecks: [
              {
                name: "build",
                status: "pending",
                url: "https://github.com/org/repo/actions/runs/123",
                jobId: 123,
              },
            ],
            comments: [
              {
                type: "comment",
                author: "reviewer",
                body: "Needs changes",
                createdAt: "2026-03-06T10:03:00.000Z",
              },
            ],
          },
        ],
        linearIssue: {
          identifier: "ENG-123",
          url: "https://linear.app/acme/issue/ENG-123",
          state: {
            name: "In Progress",
            color: "#f59e0b",
            type: "started",
          },
        },
        jiraIssue: null,
        creation: {
          phase: "starting_session",
        },
        tabs: [],
        activeTabId: null,
      },
    ]);
    expect(snapshot.notifications).toHaveLength(1);
    expect(snapshot.notifications[0]?.type).toBe("pr_opened");
  });

  it("returns blank elapsed for worktrees that never started", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "wt_idle",
      managed: true,
      branch: "feature/idle",
      path: "/repo/__worktrees/feature-idle",
      runtime: "host",
    });

    const snapshot = buildProjectSnapshot({
      projectName: "Project",
      mainBranch: "main",
      runtime,
      notifications: [],
    });

    expect(snapshot.worktrees[0]?.id).toBe("wt_idle");
    expect(snapshot.worktrees[0]?.elapsed).toBe("");
    expect(snapshot.worktrees[0]?.status).toBe("closed");
    expect(snapshot.worktrees[0]?.prs).toEqual([]);
    expect(snapshot.worktrees[0]?.linearIssue).toBeNull();
    expect(snapshot.worktrees[0]?.creation).toBeNull();
  });

  it("includes placeholder snapshots for worktrees that are still being created", () => {
    const runtime = new ProjectRuntime();

    const snapshot = buildProjectSnapshot({
      projectName: "Project",
      mainBranch: "main",
      runtime,
      notifications: [],
      creatingWorktrees: [
        {
          worktreeId: "wt_creating_new_flow",
          branch: "feature/new-flow",
          baseBranch: "main",
          path: "/repo/__worktrees/feature/new-flow",
          profile: "default",
          agentName: "codex",
          phase: "creating_worktree",
        },
      ],
      findLinearIssue: (branch) =>
        branch === "feature/new-flow"
          ? {
              identifier: "ENG-999",
              url: "https://linear.app/acme/issue/ENG-999",
              state: {
                name: "Todo",
                color: "#64748b",
                type: "unstarted",
              },
            }
          : null,
      findAgentLabel: (agentId) => (agentId === "codex" ? "Codex" : agentId),
    });

    expect(snapshot.worktrees).toEqual([
      {
        id: "wt_creating_new_flow",
        managed: false,
        branch: "feature/new-flow",
        label: null,
        baseBranch: "main",
        path: "/repo/__worktrees/feature/new-flow",
        dir: "/repo/__worktrees/feature/new-flow",
        archived: false,
        profile: "default",
        agentName: "codex",
        agentLabel: "Codex",
        agentTerminalStale: false,
        agentMode: null,
        agentWaiting: false,
        mux: false,
        dirty: false,
        unpushed: false,
        paneCount: 0,
        status: "creating",
        elapsed: "",
        services: [],
        prs: [],
        linearIssue: {
          identifier: "ENG-999",
          url: "https://linear.app/acme/issue/ENG-999",
          state: {
            name: "Todo",
            color: "#64748b",
            type: "unstarted",
          },
        },
        jiraIssue: null,
        creation: {
          phase: "creating_worktree",
        },
        tabs: [],
        activeTabId: null,
      },
    ]);
  });

  it("keeps the creating row's id once its worktree reaches the runtime", () => {
    const creating = {
      worktreeId: "wt_pending",
      branch: "feature/pending",
      path: "/repo/__worktrees/feature-pending",
      profile: "default",
      agentName: "claude",
      phase: "starting_session",
    } satisfies CreatingWorktreeState;
    const runtime = new ProjectRuntime();
    const build = (): WorktreeSnapshot[] =>
      buildProjectSnapshot({
        projectName: "Project",
        mainBranch: "main",
        runtime,
        notifications: [],
        creatingWorktrees: [creating],
      }).worktrees;

    expect(build()).toMatchObject([{ id: "wt_pending", managed: false }]);

    runtime.upsertWorktree({
      worktreeId: "wt_pending",
      managed: true,
      branch: "feature/pending",
      path: creating.path,
      runtime: "host",
    });
    const merged = build();

    expect(merged.map((worktree) => worktree.id)).toEqual(["wt_pending"]);
    expect(merged[0]?.managed).toBe(true);
    expect(merged[0]?.creation).toEqual({ phase: "starting_session" });
  });

  it("lists creations still naming their branch apart from the worktrees, under the id they keep", () => {
    const pending = {
      worktreeId: "wt_naming",
      profile: "default",
      agentName: "claude",
      phase: "naming_branch",
    } satisfies PendingWorktreeCreationState;
    const snapshot = buildProjectSnapshot({
      projectName: "Project",
      mainBranch: "main",
      runtime: new ProjectRuntime(),
      notifications: [],
      pendingCreations: [pending],
      findAgentLabel: (agentId) => (agentId === "claude" ? "Claude Code" : agentId),
    });

    expect(snapshot.worktrees).toEqual([]);
    expect(snapshot.pendingCreations).toEqual([
      {
        id: "wt_naming",
        profile: "default",
        agentName: "claude",
        agentLabel: "Claude Code",
        phase: "naming_branch",
      },
    ]);
  });

  it("has no pending creations when none were given", () => {
    const snapshot = buildProjectSnapshot({
      projectName: "Project",
      mainBranch: "main",
      runtime: new ProjectRuntime(),
      notifications: [],
    });

    expect(snapshot.pendingCreations).toEqual([]);
  });

  it("merges a creating worktree into the runtime row with its id, even after a rename", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "wt_pending",
      managed: true,
      branch: "feature/renamed",
      path: "/repo/__worktrees/a",
      runtime: "host",
    });
    runtime.upsertWorktree({
      worktreeId: "wt_other",
      managed: true,
      branch: "feature/pending",
      path: "/repo/__worktrees/b",
      runtime: "host",
    });

    const snapshot = buildProjectSnapshot({
      projectName: "Project",
      mainBranch: "main",
      runtime,
      notifications: [],
      creatingWorktrees: [
        {
          worktreeId: "wt_pending",
          branch: "feature/pending",
          path: "/repo/__worktrees/a",
          profile: "default",
          agentName: "claude",
          phase: "reconciling",
        },
      ],
    });

    expect(snapshot.worktrees.map((worktree) => [worktree.id, worktree.creation?.phase ?? null])).toEqual([
      ["wt_pending", "reconciling"],
      ["wt_other", null],
    ]);
  });

  it("merges by path while the new worktree is still listed under its unmanaged id", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "u-0123456789abcdef",
      managed: false,
      branch: "feature/pending",
      path: "/repo/__worktrees/feature-pending",
      runtime: "host",
    });

    const snapshot = buildProjectSnapshot({
      projectName: "Project",
      mainBranch: "main",
      runtime,
      notifications: [],
      creatingWorktrees: [
        {
          worktreeId: "wt_pending",
          branch: "feature/pending",
          path: "/repo/__worktrees/feature-pending",
          profile: "default",
          agentName: "claude",
          phase: "creating_worktree",
        },
      ],
    });

    expect(snapshot.worktrees.map((worktree) => worktree.id)).toEqual(["wt_pending"]);
  });

  it("does not merge a creation into another creation's row of the same branch", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "u-fedcba9876543210",
      managed: false,
      branch: "feature/pending",
      path: "/repo/__worktrees/feature-pending-a",
      runtime: "host",
    });
    const creating = (worktreeId: string, path: string): CreatingWorktreeState => ({
      worktreeId,
      branch: "feature/pending",
      path,
      profile: "default",
      agentName: "claude",
      phase: "creating_worktree",
    });

    const snapshot = buildProjectSnapshot({
      projectName: "Project",
      mainBranch: "main",
      runtime,
      notifications: [],
      creatingWorktrees: [
        creating("wt_a", "/repo/__worktrees/feature-pending-a"),
        creating("wt_b", "/repo/__worktrees/feature-pending-b"),
      ],
    });

    expect(snapshot.worktrees.map((worktree) => [worktree.id, worktree.path])).toEqual([
      ["wt_a", "/repo/__worktrees/feature-pending-a"],
      ["wt_b", "/repo/__worktrees/feature-pending-b"],
    ]);
  });

  it("lists a creating worktree first, then closed ones by branch", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "wt_zebra",
      managed: true,
      branch: "feature/zebra",
      path: "/repo/__worktrees/feature-zebra",
      runtime: "host",
    });
    runtime.upsertWorktree({
      worktreeId: "wt_middle",
      managed: true,
      branch: "feature/middle",
      path: "/repo/__worktrees/feature-middle",
      runtime: "host",
    });

    const snapshot = buildProjectSnapshot({
      projectName: "Project",
      mainBranch: "main",
      runtime,
      notifications: [],
      creatingWorktrees: [
        {
          worktreeId: "wt_creating_alpha",
          branch: "feature/alpha",
          path: "/repo/__worktrees/feature-alpha",
          profile: "default",
          agentName: "claude",
          phase: "creating_worktree",
        },
      ],
      findAgentLabel: (agentId) => (agentId === "claude" ? "Claude" : agentId),
    });

    expect(snapshot.worktrees.map((worktree) => worktree.branch)).toEqual([
      "feature/alpha",
      "feature/middle",
      "feature/zebra",
    ]);
  });

  it("lists worktrees being created before open ones", () => {
    const runtime = new ProjectRuntime();
    runtime.upsertWorktree({
      worktreeId: "wt_alpha",
      managed: true,
      branch: "feature/alpha",
      path: "/repo/__worktrees/feature-alpha",
      runtime: "host",
    });
    runtime.setSessionState("wt_alpha", { exists: true, sessionName: "wm-project", paneCount: 1 });

    const snapshot = buildProjectSnapshot({
      projectName: "Project",
      mainBranch: "main",
      runtime,
      notifications: [],
      creatingWorktrees: [
        {
          worktreeId: "wt_creating_zulu",
          branch: "feature/zulu",
          path: "/repo/__worktrees/feature-zulu",
          profile: "default",
          agentName: "claude",
          phase: "creating_worktree",
        },
      ],
    });

    expect(snapshot.worktrees.map((worktree) => worktree.branch)).toEqual(["feature/zulu", "feature/alpha"]);
    expect(snapshot.worktrees[1]?.mux).toBe(true);
  });

  it("orders open worktrees first, then closed ones by pr state", () => {
    const runtime = new ProjectRuntime();
    const addWorktree = (worktreeId: string, branch: string): void => {
      runtime.upsertWorktree({
        worktreeId,
        managed: true,
        branch,
        path: `/repo/__worktrees/${worktreeId}`,
        runtime: "host",
      });
    };
    const openSession = (worktreeId: string): void => {
      runtime.setSessionState(worktreeId, { exists: true, sessionName: `wm-${worktreeId}`, paneCount: 1 });
    };
    const addPr = (worktreeId: string, state: PrEntry["state"]): void => {
      runtime.setPrs(worktreeId, [
        {
          repo: "org/repo",
          number: 1,
          state,
          isDraft: false,
          reviewDecision: "none",
          url: "https://github.com/org/repo/pull/1",
          updatedAt: "2026-03-06T10:02:00.000Z",
          ciStatus: "none",
          ciChecks: [],
          comments: [],
        },
      ]);
    };

    addWorktree("wt_open_zulu", "feature/open-zulu");
    openSession("wt_open_zulu");
    addWorktree("wt_open_alpha", "feature/open-alpha");
    openSession("wt_open_alpha");
    addWorktree("wt_closed_no_pr", "feature/closed-no-pr");
    addWorktree("wt_closed_merged_pr", "feature/closed-merged-pr");
    addPr("wt_closed_merged_pr", "merged");
    addWorktree("wt_closed_closed_pr", "feature/closed-closed-pr");
    addPr("wt_closed_closed_pr", "closed");
    addWorktree("wt_closed_open_pr", "feature/closed-open-pr");
    addPr("wt_closed_open_pr", "open");

    const snapshot = buildProjectSnapshot({
      projectName: "Project",
      mainBranch: "main",
      runtime,
      notifications: [],
    });

    expect(snapshot.worktrees.map((worktree) => worktree.branch)).toEqual([
      "feature/open-alpha",
      "feature/open-zulu",
      "feature/closed-open-pr",
      "feature/closed-closed-pr",
      "feature/closed-merged-pr",
      "feature/closed-no-pr",
    ]);
  });

  it("shows a chat worktree, which has no window while it has no pane, as idle and open before its first turn", () => {
    const runtime = new ProjectRuntime();
    for (const [worktreeId, branch] of [
      ["wt_chat", "feature/zulu-chat"],
      ["wt_closed", "feature/alpha-closed"],
    ]) {
      runtime.upsertWorktree({
        worktreeId,
        managed: true,
        branch,
        path: `/repo/__worktrees/${worktreeId}`,
        runtime: "host",
      });
    }

    const snapshot = buildProjectSnapshot({
      projectName: "Project",
      mainBranch: "main",
      runtime,
      notifications: [],
      findAgentMode: (worktreeId) => ({
        agentMode: worktreeId === "wt_chat" ? "chat" : "terminal",
        agentWaiting: false,
      }),
    });

    expect(snapshot.worktrees.map(({ branch, status, mux }) => ({ branch, status, mux }))).toEqual([
      { branch: "feature/zulu-chat", status: "idle", mux: false },
      { branch: "feature/alpha-closed", status: "closed", mux: false },
    ]);
  });
});
