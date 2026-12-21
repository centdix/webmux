import { describe, expect, it } from "bun:test";
import {
  AllProjectWorktreesResponseSchema,
  CreateWorktreeRequestSchema,
  CreateWorktreeResponseSchema,
  JiraIssueSchema,
  OpenWorktreeResponseSchema,
  ProjectSnapshotSchema,
  ProjectWorktreeSnapshotSchema,
  PruneWorktreesRequestSchema,
  PruneWorktreesResponseSchema,
  RemoveWorktreeRequestSchema,
  RemoveWorktreeResponseSchema,
  RegisterWorktreeArtifactRequestSchema,
  WorktreeArtifactSchema,
  WorktreePaneOutputQuerySchema,
} from "./schemas";
import {
  AGENT_CHAT_MESSAGE_MAX_LENGTH,
  AgentChatEditQueuedRequestSchema,
  AgentChatSendRequestSchema,
} from "./agent-chat";

const worktree = {
  id: "u-0123456789abcdef",
  managed: false,
  branch: "feature/search",
  label: null,
  path: "/repo/__worktrees/feature-search",
  dir: "/repo/__worktrees/feature-search",
  archived: false,
  profile: null,
  agentName: null,
  agentLabel: null,
  agentTerminalStale: false,
  mux: false,
  dirty: false,
  unpushed: false,
  paneCount: 0,
  status: "closed",
  elapsed: "",
  services: [],
  prs: [],
  linearIssue: null,
  creation: null,
};

describe("ProjectWorktreeSnapshotSchema", () => {
  it("carries the runtime worktree id", () => {
    expect(ProjectWorktreeSnapshotSchema.parse(worktree).id).toBe("u-0123456789abcdef");
  });

  it("requires the id", () => {
    const { id: _id, ...withoutId } = worktree;
    expect(ProjectWorktreeSnapshotSchema.safeParse(withoutId).success).toBe(false);
  });

  it("accepts a linked Jira ticket, none, and an older snapshot without the field", () => {
    const jiraIssue = {
      key: "WEB2-45",
      url: "https://webmux-test.atlassian.net/browse/WEB2-45",
      status: { name: "To Do", category: "new" },
    };
    expect(ProjectWorktreeSnapshotSchema.parse({ ...worktree, jiraIssue }).jiraIssue).toEqual(jiraIssue);
    const unknownStatus = { ...jiraIssue, status: null };
    expect(ProjectWorktreeSnapshotSchema.parse({ ...worktree, jiraIssue: unknownStatus }).jiraIssue).toEqual(
      unknownStatus,
    );
    expect(ProjectWorktreeSnapshotSchema.parse({ ...worktree, jiraIssue: null }).jiraIssue).toBeNull();
    expect(ProjectWorktreeSnapshotSchema.parse(worktree)).not.toHaveProperty("jiraIssue");
  });

  it("requires managed status and preserves it independently of the id", () => {
    const { managed: _managed, ...withoutManaged } = worktree;
    expect(ProjectWorktreeSnapshotSchema.safeParse(withoutManaged).success).toBe(false);
    expect(ProjectWorktreeSnapshotSchema.parse(worktree).managed).toBe(false);
    expect(ProjectWorktreeSnapshotSchema.parse({ ...worktree, managed: true }).managed).toBe(true);
  });
});

const pendingCreation = {
  id: "0b8c5d2e-4f1a-4c3e-9a7b-1d2e3f4a5b6c",
  profile: "default",
  agentName: "claude",
  agentLabel: "Claude Code",
  phase: "naming_branch",
};

describe("pending creations", () => {
  it("lists creations still naming their branch on the project snapshot", () => {
    const snapshot = ProjectSnapshotSchema.parse({
      project: { name: "webmux", mainBranch: "main" },
      worktrees: [worktree],
      pendingCreations: [pendingCreation],
      notifications: [],
    });
    expect(snapshot.pendingCreations).toEqual([pendingCreation]);
  });

  it("lists them per project in the hub listing", () => {
    const response = AllProjectWorktreesResponseSchema.parse({
      projects: [{ prefix: "webmux", name: "webmux", worktrees: [], pendingCreations: [pendingCreation], error: null }],
    });
    expect(response.projects[0]?.pendingCreations).toEqual([pendingCreation]);
  });

  it("defaults to none for servers that do not send them", () => {
    const response = AllProjectWorktreesResponseSchema.parse({
      projects: [{ prefix: "webmux", name: "webmux", worktrees: [worktree], error: null }],
    });
    expect(response.projects[0]?.pendingCreations).toEqual([]);
  });

  it("rejects a pending creation without its id", () => {
    const { id: _id, ...withoutId } = pendingCreation;
    expect(
      ProjectSnapshotSchema.safeParse({
        project: { name: "webmux", mainBranch: "main" },
        worktrees: [],
        pendingCreations: [withoutId],
        notifications: [],
      }).success,
    ).toBe(false);
  });
});

describe("JiraIssueSchema", () => {
  it("requires the status a linked ticket may lack", () => {
    const issue = {
      key: "WEB2-45",
      url: "https://webmux-test.atlassian.net/browse/WEB2-45",
      status: { name: "To Do", category: "new" },
      title: "Fix upload",
      projectKey: "WEB2",
      priority: null,
      description: null,
      branchName: "WEB2-45-fix-upload",
    };
    expect(JiraIssueSchema.parse(issue)).toMatchObject(issue);
    expect(JiraIssueSchema.safeParse({ ...issue, status: null }).success).toBe(false);
  });
});

describe("CreateWorktreeRequestSchema", () => {
  it.each(["ENG-123", "WEB2-45", "A1B2-7"])("accepts the Jira key %s", (issueKey) => {
    const request = { fromJira: { issueKey }, branch: "my-branch", prompt: "Start with the tests" };
    expect(CreateWorktreeRequestSchema.parse(request)).toEqual(request);
  });

  it.each([
    "",
    "ENG",
    "ENG-",
    "-123",
    "123",
    "2WEB-45",
    "E-1",
    "eng-123",
    "ENG_1-2",
    " ENG-123",
    "ENG-123\n",
    "ENG-12a",
  ])("rejects the malformed Jira key %j", (issueKey) => {
    expect(CreateWorktreeRequestSchema.safeParse({ fromJira: { issueKey } }).success).toBe(false);
  });

  it("accepts ordinary and Linear requests unchanged", () => {
    for (const request of [{}, { branch: "plain", agent: "claude" }, { fromLinear: { issueId: "ENG-123" } }]) {
      expect(CreateWorktreeRequestSchema.parse(request)).toEqual(request);
    }
  });
});

const tmuxTarget = { session: "wm-webmux-1a2b3c4d", windowTarget: "wm-webmux-1a2b3c4d:=wm-feature/search" };

describe("CreateWorktreeResponseSchema", () => {
  it("carries each created worktree's id with its branch, primary first", () => {
    const response = {
      worktrees: [
        { worktreeId: "wt-claude", branch: "claude-feature/search", tmux: tmuxTarget },
        { worktreeId: "wt-codex", branch: "codex-feature/search", tmux: tmuxTarget },
      ],
    };
    expect(CreateWorktreeResponseSchema.parse(response)).toEqual(response);
    expect(CreateWorktreeResponseSchema.safeParse({ worktrees: [] }).success).toBe(false);
    expect(CreateWorktreeResponseSchema.safeParse({ worktrees: [{ branch: "a" }] }).success).toBe(false);
    expect(CreateWorktreeResponseSchema.safeParse({ worktrees: [{ worktreeId: "wt", branch: "a" }] }).success).toBe(
      false,
    );
  });
});

describe("tmux targets", () => {
  it("are required on open responses", () => {
    expect(OpenWorktreeResponseSchema.parse({ ok: true, tmux: tmuxTarget })).toEqual({ ok: true, tmux: tmuxTarget });
    expect(OpenWorktreeResponseSchema.safeParse({ ok: true }).success).toBe(false);
  });
});

describe("worktree artifact schemas", () => {
  it("requires a non-empty path and an optional title on register", () => {
    expect(RegisterWorktreeArtifactRequestSchema.parse({ path: "/a/plan.md", title: "Plan" })).toEqual({
      path: "/a/plan.md",
      title: "Plan",
    });
    expect(RegisterWorktreeArtifactRequestSchema.parse({ path: "/a/plan.md" })).toEqual({ path: "/a/plan.md" });
    expect(RegisterWorktreeArtifactRequestSchema.safeParse({ path: "" }).success).toBe(false);
    expect(RegisterWorktreeArtifactRequestSchema.safeParse({ title: "x" }).success).toBe(false);
  });

  it("accepts a stat-ed artifact view and rejects an unknown kind", () => {
    const artifact = {
      id: "plan",
      path: "/a/plan.md",
      title: "plan.md",
      kind: "markdown",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      url: "http://localhost:5111/?artifact=plan#webmux/main",
      exists: false,
      mtimeMs: null,
      size: null,
    };
    expect(WorktreeArtifactSchema.parse(artifact)).toEqual(artifact);
    expect(WorktreeArtifactSchema.safeParse({ ...artifact, kind: "pdf" }).success).toBe(false);
    expect(WorktreeArtifactSchema.safeParse({ ...artifact, size: undefined }).success).toBe(false);
  });
});

describe("RemoveWorktreeSchema", () => {
  it("accepts an empty body and the force and keepBranch options", () => {
    expect(RemoveWorktreeRequestSchema.parse({})).toEqual({});
    expect(RemoveWorktreeRequestSchema.parse({ force: true, keepBranch: true })).toEqual({
      force: true,
      keepBranch: true,
    });
    expect(RemoveWorktreeRequestSchema.safeParse({ force: "yes" }).success).toBe(false);
  });

  it("reports whether the branch was deleted", () => {
    expect(RemoveWorktreeResponseSchema.parse({ ok: true, branchDeleted: false })).toEqual({
      ok: true,
      branchDeleted: false,
    });
    expect(RemoveWorktreeResponseSchema.safeParse({ ok: true }).success).toBe(false);
  });
});

describe("PruneWorktreesSchema", () => {
  it("accepts the branches confirmed from a dry run", () => {
    expect(PruneWorktreesRequestSchema.parse({ branches: ["feature/a"] })).toEqual({ branches: ["feature/a"] });
    expect(PruneWorktreesRequestSchema.parse({ dryRun: true })).toEqual({ dryRun: true });
  });

  it("reports removed, skipped and failed branches", () => {
    const response = {
      branches: ["feature/a"],
      skipped: [{ branch: "feature/b", reason: "reopened" }],
      failed: [{ branch: "feature/c", error: "boom" }],
    };
    expect(PruneWorktreesResponseSchema.parse(response)).toEqual(response);
    expect(PruneWorktreesResponseSchema.safeParse({ branches: [] }).success).toBe(false);
  });
});

describe("WorktreePaneOutputQuerySchema", () => {
  it("reads lines from the query string and rejects a count below 1", () => {
    expect(WorktreePaneOutputQuerySchema.parse({ lines: "20" })).toEqual({ lines: 20 });
    expect(WorktreePaneOutputQuerySchema.parse({})).toEqual({});
    expect(WorktreePaneOutputQuerySchema.safeParse({ lines: "0" }).success).toBe(false);
    expect(WorktreePaneOutputQuerySchema.safeParse({ lines: "ten" }).success).toBe(false);
  });
});

describe("chat message schemas", () => {
  it("bound the text of a sent or queued message", () => {
    const longest = "x".repeat(AGENT_CHAT_MESSAGE_MAX_LENGTH);
    expect(AgentChatSendRequestSchema.safeParse({ text: longest }).success).toBe(true);
    expect(AgentChatSendRequestSchema.safeParse({ text: `${longest}x` }).success).toBe(false);
    expect(AgentChatEditQueuedRequestSchema.safeParse({ text: `${longest}x` }).success).toBe(false);
  });
});
