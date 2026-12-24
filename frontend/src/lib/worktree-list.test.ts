import { describe, expect, it } from "vitest";
import {
  buildProjectListRows,
  buildWorktreeListRows,
  countAgentStatusesIn,
  keysWithAgentStatus,
  matchesWorktreeSearch,
  reorderBlocks,
  worktreeRowsOf,
} from "./worktree-list";
import type { ActiveListRow, PendingCreationInfo, WorktreeInfo, WorktreeListRow } from "./types";

function createWorktree(branch: string, overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    project: "webmux",
    id: `wt-${branch}`,
    branch,
    label: null,
    managed: true,
    archived: false,
    agent: "waiting",
    mux: "",
    path: `/repo/__worktrees/${branch}`,
    dir: `/repo/__worktrees/${branch}`,
    dirty: false,
    unpushed: false,
    status: "idle",
    elapsed: "",
    profile: null,
    agentName: null,
    agentLabel: null,
    agentTerminalStale: false,
    agentMode: null,
    agentWaiting: false,
    services: [],
    paneCount: 1,
    prs: [],
    linearIssue: null,
    jiraIssue: null,
    creating: false,
    creationPhase: null,
    tabs: [],
    activeTabId: null,
    ...overrides,
  };
}

describe("buildWorktreeListRows", () => {
  it("nests child worktrees under their base worktree when it exists", () => {
    const rows = buildWorktreeListRows([
      createWorktree("feature/base"),
      createWorktree("feature/child-a", { baseBranch: "feature/base" }),
      createWorktree("feature/grandchild", { baseBranch: "feature/child-a" }),
      createWorktree("feature/child-b", { baseBranch: "feature/base" }),
    ]);

    expect(rows.map((row) => [row.worktree.branch, row.depth])).toEqual([
      ["feature/base", 0],
      ["feature/child-a", 1],
      ["feature/grandchild", 2],
      ["feature/child-b", 1],
    ]);
  });

  it("keeps a worktree at the top level when its base worktree is not visible", () => {
    const rows = buildWorktreeListRows([
      createWorktree("feature/child", { baseBranch: "feature/missing-base" }),
      createWorktree("feature/other"),
    ]);

    expect(rows.map((row) => [row.worktree.branch, row.depth])).toEqual([
      ["feature/child", 0],
      ["feature/other", 0],
    ]);
  });

  it("matches label and profile text when searching worktrees", () => {
    expect(
      matchesWorktreeSearch(createWorktree("feature/random-fallback", { label: "Search ranking" }), "ranking"),
    ).toBe(true);
    expect(matchesWorktreeSearch(createWorktree("feature/active", { profile: "sandbox" }), "sand")).toBe(true);
    expect(matchesWorktreeSearch(createWorktree("feature/other"), "ranking")).toBe(false);
  });

  it("matches the key of a worktree's Jira ticket, in any case", () => {
    const jiraIssue = { key: "ENG-123", url: "https://example.atlassian.net/browse/ENG-123", status: null };

    expect(matchesWorktreeSearch(createWorktree("my-login-work", { jiraIssue }), "eng-123")).toBe(true);
    expect(matchesWorktreeSearch(createWorktree("my-login-work"), "eng-123")).toBe(false);
  });
});

function createRow(branch: string, overrides: Partial<WorktreeInfo> = {}): WorktreeListRow {
  return { kind: "worktree", worktree: createWorktree(branch, { mux: "✓", ...overrides }), depth: 0 };
}

describe("countAgentStatusesIn", () => {
  const rows = [
    createRow("a", { agent: "waiting" }),
    createRow("b", { agent: "error" }),
    createRow("c", { agent: "waiting" }),
    createRow("d", { agent: "working" }),
    createRow("e", { agent: "idle" }),
  ];

  it("counts waiting and error rows within the given key set", () => {
    expect(countAgentStatusesIn(rows, new Set(["webmux:wt-b", "webmux:wt-c"]))).toEqual({
      waiting: 1,
      error: 1,
      "done-unread": 0,
    });
  });

  it("counts every row when no key set is given", () => {
    expect(countAgentStatusesIn(rows)).toEqual({ waiting: 2, error: 1, "done-unread": 0 });
  });

  it("returns zero counts for an empty set", () => {
    expect(countAgentStatusesIn(rows, new Set())).toEqual({ waiting: 0, error: 0, "done-unread": 0 });
  });

  it("ignores working and idle rows even when in the set", () => {
    expect(countAgentStatusesIn(rows, new Set(["webmux:wt-d", "webmux:wt-e"]))).toEqual({
      waiting: 0,
      error: 0,
      "done-unread": 0,
    });
  });

  it("does not count rows whose agent icon would be hidden (closed or creating)", () => {
    const closedRows = [
      createRow("closed", { agent: "waiting", mux: "" }),
      createRow("creating", { agent: "error", creating: true }),
      createRow("live", { agent: "waiting" }),
    ];
    expect(
      countAgentStatusesIn(closedRows, new Set(["webmux:wt-closed", "webmux:wt-creating", "webmux:wt-live"])),
    ).toEqual({
      waiting: 1,
      error: 0,
      "done-unread": 0,
    });
  });

  it("counts done rows only when they are unread", () => {
    const doneRows = [
      createRow("seen", { agent: "done" }),
      createRow("unseen-a", { agent: "done" }),
      createRow("unseen-b", { agent: "done" }),
    ];
    const keys = new Set(["webmux:wt-seen", "webmux:wt-unseen-a", "webmux:wt-unseen-b"]);
    const notified = new Set(["webmux:wt-unseen-a", "webmux:wt-unseen-b"]);
    expect(countAgentStatusesIn(doneRows, keys, notified)).toEqual({
      waiting: 0,
      error: 0,
      "done-unread": 2,
    });
  });
});

describe("keysWithAgentStatus", () => {
  const rows = [
    createRow("first", { agent: "waiting" }),
    createRow("closed", { agent: "waiting", mux: "" }),
    createRow("err", { agent: "error" }),
    createRow("second", { agent: "waiting" }),
  ];

  it("returns matching keys in list order, skipping hidden-icon rows", () => {
    expect(keysWithAgentStatus(rows, "waiting")).toEqual(["webmux:wt-first", "webmux:wt-second"]);
    expect(keysWithAgentStatus(rows, "error")).toEqual(["webmux:wt-err"]);
  });

  it("restricts matches to the given key set when provided", () => {
    expect(keysWithAgentStatus(rows, "waiting", new Set(["webmux:wt-second"]))).toEqual(["webmux:wt-second"]);
  });
});

function createPending(id: string): PendingCreationInfo {
  return {
    project: "webmux",
    id,
    profile: "default",
    agentName: "claude",
    agentLabel: "Claude",
    phase: "naming_branch",
  };
}

function branchesOf(rows: ActiveListRow[]): Array<[string, number]> {
  return rows.map((row) => [row.kind === "pending" ? `(pending ${row.pending.id})` : row.worktree.branch, row.depth]);
}

describe("buildProjectListRows", () => {
  const worktrees = [
    createWorktree("main"),
    createWorktree("feat/search"),
    createWorktree("feat/search-child", { baseBranch: "feat/search" }),
    createWorktree("old", { archived: true }),
    createWorktree("old-child", { archived: true, baseBranch: "old" }),
  ];

  it("splits active and archived rows, each nesting its own sub-worktrees", () => {
    const rows = buildProjectListRows(worktrees, [], { query: "", favorites: new Set(), movedWorktrees: new Map() });

    expect(branchesOf(rows.active)).toEqual([
      ["main", 0],
      ["feat/search", 0],
      ["feat/search-child", 1],
    ]);
    expect(branchesOf(rows.archived)).toEqual([
      ["old", 0],
      ["old-child", 1],
    ]);
  });

  it("groups worktrees by management status, not id, while keeping creations active", () => {
    const rows = buildProjectListRows(
      [
        createWorktree("feat/a"),
        createWorktree("external", { managed: false }),
        createWorktree("adopted", { id: "u-0123456789abcdef" }),
        createWorktree("external-old", { id: "u-fedcba9876543210", managed: false, archived: true }),
        createWorktree("new", { managed: false, creating: true }),
      ],
      [],
      { query: "", favorites: new Set(), movedWorktrees: new Map() },
    );

    expect(branchesOf(rows.active)).toEqual([
      ["feat/a", 0],
      ["adopted", 0],
      ["new", 0],
    ]);
    expect(branchesOf(rows.unmanaged)).toEqual([["external", 0]]);
    expect(branchesOf(rows.archived)).toEqual([["external-old", 0]]);
  });

  it("filters both groups by the search", () => {
    const rows = buildProjectListRows(worktrees, [], { query: "old", favorites: new Set(), movedWorktrees: new Map() });

    expect(rows.active).toEqual([]);
    expect(branchesOf(rows.archived)).toEqual([
      ["old", 0],
      ["old-child", 1],
    ]);
  });

  it("lists favorites first, keyed by project", () => {
    const rows = buildProjectListRows(worktrees, [], {
      query: "",
      favorites: new Set(["webmux:wt-feat/search", "other:main"]),
      movedWorktrees: new Map(),
    });

    expect(branchesOf(rows.active)).toEqual([
      ["feat/search", 0],
      ["feat/search-child", 1],
      ["main", 0],
    ]);
  });

  it("puts creations still naming their branch at the top of the active rows, whatever the search", () => {
    const rows = buildProjectListRows(worktrees, [createPending("wt-a"), createPending("wt-b")], {
      query: "zzz",
      favorites: new Set(),
      movedWorktrees: new Map(),
    });

    expect(branchesOf(rows.active)).toEqual([
      ["(pending wt-a)", 0],
      ["(pending wt-b)", 0],
    ]);
    expect(rows.archived).toEqual([]);
  });

  it("puts creations still naming their branch right after the favorites, where their worktree will land", () => {
    const rows = buildProjectListRows(worktrees, [createPending("wt-a")], {
      query: "",
      favorites: new Set(["webmux:wt-feat/search"]),
      movedWorktrees: new Map(),
    });

    expect(branchesOf(rows.active)).toEqual([
      ["feat/search", 0],
      ["feat/search-child", 1],
      ["(pending wt-a)", 0],
      ["main", 0],
    ]);
  });
});

describe("reordering worktrees", () => {
  const worktrees = [
    createWorktree("main"),
    createWorktree("feat"),
    createWorktree("feat-1", { baseBranch: "feat" }),
    createWorktree("feat-2", { baseBranch: "feat" }),
    createWorktree("fix"),
    createWorktree("star"),
  ];
  const favorites = new Set(["webmux:wt-star"]);

  it("offers the worktrees under the same parent that are favorites alike, with their sub-worktrees", () => {
    const { active } = buildProjectListRows(worktrees, [createPending("wt-new")], {
      query: "",
      favorites,
      movedWorktrees: new Map(),
    });

    expect(reorderBlocks(active, "webmux:wt-fix", favorites)).toEqual([
      { key: "webmux:wt-main", rowKeys: ["webmux:wt-main"] },
      { key: "webmux:wt-feat", rowKeys: ["webmux:wt-feat", "webmux:wt-feat-1", "webmux:wt-feat-2"] },
      { key: "webmux:wt-fix", rowKeys: ["webmux:wt-fix"] },
    ]);
    expect(reorderBlocks(active, "webmux:wt-feat-2", favorites).map(({ key }) => key)).toEqual([
      "webmux:wt-feat-1",
      "webmux:wt-feat-2",
    ]);
    expect(reorderBlocks(active, "webmux:wt-star", favorites).map(({ key }) => key)).toEqual(["webmux:wt-star"]);
  });

  it("places moved worktrees among their siblings, below the favorites", () => {
    const { active } = buildProjectListRows(worktrees, [], {
      query: "",
      favorites,
      movedWorktrees: new Map([
        ["webmux:wt-fix", []],
        ["webmux:wt-feat-2", []],
      ]),
    });

    expect(branchesOf(active)).toEqual([
      ["star", 0],
      ["fix", 0],
      ["main", 0],
      ["feat", 0],
      ["feat-2", 1],
      ["feat-1", 1],
    ]);
  });
});

describe("worktreeRowsOf", () => {
  it("leaves out creations still naming their branch", () => {
    const worktreeRow: WorktreeListRow = { kind: "worktree", worktree: createWorktree("main"), depth: 0 };
    expect(worktreeRowsOf([{ kind: "pending", pending: createPending("wt-a"), depth: 0 }, worktreeRow])).toEqual([
      worktreeRow,
    ]);
  });
});
