import type { AppNotification, LinkedRepoInfo, PrEntry, WorktreeInfo } from "../lib/types";

export function wt(branch: string, overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    project: "webmux",
    id: branch,
    branch,
    label: null,
    archived: false,
    agent: "working",
    mux: "✓",
    path: `/home/dev/webmux__worktrees/${branch}`,
    dir: `/home/dev/webmux__worktrees/${branch}`,
    dirty: false,
    unpushed: false,
    status: "running",
    elapsed: "12m",
    profile: "default",
    agentName: "claude",
    agentLabel: "Claude",
    agentTerminalStale: false,
    agentMode: "chat",
    agentWaiting: false,
    services: [],
    paneCount: 2,
    prs: [],
    linearIssue: null,
    creating: false,
    creationPhase: null,
    source: "ui",
    oneshot: null,
    tabs: [],
    activeTabId: null,
    ...overrides,
  };
}

export function pr(number: number, overrides: Partial<PrEntry> = {}): PrEntry {
  return {
    repo: "",
    number,
    state: "open",
    isDraft: false,
    reviewDecision: "none",
    url: `https://github.com/acme/repo/pull/${number}`,
    updatedAt: "2026-12-12T10:00:00Z",
    ciStatus: "success",
    ciChecks: [{ name: "test", status: "success", url: null, runId: null }],
    comments: [],
    ...overrides,
  };
}

function comments(count: number): PrEntry["comments"] {
  return Array.from({ length: count }, (_, i) => ({
    type: "inline" as const,
    author: "reviewer",
    body: "Could we avoid the extra fetch here?",
    createdAt: "2026-12-12T09:00:00Z",
    path: "src/server.ts",
    line: 40 + i,
  }));
}

export const LINKED_REPOS: LinkedRepoInfo[] = [{ alias: "api", dir: "/home/dev/api" }];

export interface Scenario {
  id: string;
  name: string;
  worktree: WorktreeInfo;
}

export const SCENARIOS: Scenario[] = [
  {
    id: "plain",
    name: "Fresh worktree, nothing yet",
    worktree: wt("fix-login-redirect", { agent: "idle", agentMode: "terminal" }),
  },
  {
    id: "typical",
    name: "Label, one PR with CI + comments, services",
    worktree: wt("redesign-worktree-topbar", {
      label: "Redesign the worktree top bar",
      dirty: true,
      prs: [pr(221, { ciStatus: "pending", comments: comments(3) })],
      services: [
        { name: "web", port: 5112, running: true },
        { name: "api", port: 5111, running: true },
      ],
      linearIssue: {
        identifier: "WMX-142",
        url: "https://linear.app/x/WMX-142",
        state: { name: "In Progress", color: "#f2c94c", type: "started" },
      },
    }),
  },
  {
    id: "heavy",
    name: "Long names, several PRs, linked repo",
    worktree: wt("feat-hub-listing-for-all-projects-with-pagination-and-filters", {
      label: "Hub listing for all projects with pagination, filters and saved views",
      unpushed: true,
      agentWaiting: true,
      prs: [
        pr(198, { reviewDecision: "approved", comments: comments(1) }),
        pr(204, {
          isDraft: true,
          ciStatus: "failed",
          ciChecks: [{ name: "e2e", status: "failed", url: null, runId: 1 }],
        }),
        pr(77, { repo: "api", reviewDecision: "changes_requested", comments: comments(5) }),
      ],
      services: [
        { name: "web", port: 4100, running: true },
        { name: "api", port: 4101, running: false },
      ],
    }),
  },
  {
    id: "archived",
    name: "Archived, merged PR, closed window",
    worktree: wt("chore-bump-deps", {
      archived: true,
      mux: "",
      agent: "idle",
      agentMode: null,
      prs: [pr(150, { state: "merged" })],
    }),
  },
];

export const NOTIFICATIONS: AppNotification[] = [
  {
    id: 3,
    project: "webmux",
    worktreeId: "redesign-worktree-topbar",
    branch: "redesign-worktree-topbar",
    type: "agent_stopped",
    message: "Agent finished",
    timestamp: Date.now() - 60_000,
  },
  {
    id: 2,
    project: "webmux",
    worktreeId: "fix-login-redirect",
    branch: "fix-login-redirect",
    type: "pr_opened",
    message: "PR #221 opened",
    timestamp: Date.now() - 3_600_000,
  },
];
