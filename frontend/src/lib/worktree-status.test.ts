import { describe, expect, it } from "vitest";
import type { PrEntry, WorktreeInfo } from "./types";
import {
  attentionLabel,
  attentionOf,
  creatingLabel,
  prStateLabel,
  prStateOf,
  rowPr,
  sortedPrs,
} from "./worktree-status";

function createWorktree(overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    project: "webmux",
    id: "wt-feat",
    branch: "feat",
    label: null,
    managed: true,
    archived: false,
    agent: "idle",
    mux: "✓",
    path: "/repo/feat",
    dir: "/repo/feat",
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

function createPr(overrides: Partial<PrEntry> = {}): PrEntry {
  return {
    repo: "",
    number: 7,
    state: "open",
    isDraft: false,
    reviewDecision: "none",
    url: "https://example.com/pr/7",
    updatedAt: "",
    ciStatus: "success",
    ciChecks: [],
    comments: [],
    ...overrides,
  };
}

const none = new Set<string>();

describe("attentionOf", () => {
  it("ranks creation, then the agent's needs, then closed, working and idle", () => {
    expect(attentionOf(createWorktree({ creating: true, agent: "waiting" }), none)).toBe("creating");
    expect(attentionOf(createWorktree({ agent: "waiting" }), none)).toBe("waiting");
    expect(attentionOf(createWorktree({ agent: "error" }), none)).toBe("error");
    expect(attentionOf(createWorktree({ agent: "done" }), new Set(["webmux:wt-feat"]))).toBe("unread");
    expect(attentionOf(createWorktree({ agent: "done" }), none)).toBe("idle");
    expect(attentionOf(createWorktree({ agent: "waiting", mux: "" }), none)).toBe("closed");
    expect(attentionOf(createWorktree({ agent: "working" }), none)).toBe("working");
  });

  it("treats a chat-mode worktree without a tmux window as live, and flags a waiting chat", () => {
    const none = new Set<string>();
    expect(attentionOf(createWorktree({ agentMode: "chat", mux: "", agent: "working" }), none)).toBe("working");
    expect(attentionOf(createWorktree({ agentMode: "chat", mux: "", agentWaiting: true }), none)).toBe("waiting");
    expect(attentionOf(createWorktree({ agentMode: null, mux: "" }), none)).toBe("closed");
  });

  it("does not flag an idle chat as waiting: in chat mode only a pending request waits", () => {
    const none = new Set<string>();
    // The server reports a chat worktree as idle before its first turn, and keeps a TUI's idle after a switch.
    expect(attentionOf(createWorktree({ agentMode: "chat", mux: "", status: "idle", agent: "waiting" }), none)).toBe(
      "idle",
    );
    expect(attentionOf(createWorktree({ agentMode: "terminal", agent: "waiting" }), none)).toBe("waiting");
  });

  it("labels the creation phase", () => {
    const creating = createWorktree({ creating: true, creationPhase: "preparing_runtime" });
    expect(attentionLabel("creating", creating)).toBe("Preparing runtime…");
    expect(attentionLabel("waiting", creating)).toBe("Waiting for input");
  });

  it("labels a creation still naming its branch", () => {
    expect(creatingLabel("naming_branch")).toBe("Naming branch…");
  });
});

describe("PR state", () => {
  it("reduces a PR to its state", () => {
    expect(prStateOf(createPr())).toBe("open");
    expect(prStateOf(createPr({ isDraft: true, ciStatus: "failed" }))).toBe("draft");
    expect(prStateOf(createPr({ state: "merged" }))).toBe("merged");
    expect(prStateOf(createPr({ state: "closed", isDraft: true }))).toBe("closed");
  });

  it("labels the PR with its number, linked repo and state", () => {
    expect(prStateLabel(createPr({ ciStatus: "failed" }))).toBe("#7 · Open");
    expect(prStateLabel(createPr({ repo: "shared", state: "merged" }))).toBe("#7 (shared) · Merged");
  });

  it("shows every row's PR, preferring the open one", () => {
    expect(rowPr(createWorktree())).toBeNull();
    const draft = createPr({ isDraft: true });
    expect(rowPr(createWorktree({ prs: [draft] }))).toBe(draft);
    const merged = createPr({ number: 1, state: "merged" });
    const open = createPr({ number: 2 });
    expect(rowPr(createWorktree({ prs: [merged] }))).toBe(merged);
    expect(rowPr(createWorktree({ prs: [merged, open] }))).toBe(open);
  });

  it("puts the PR of the worktree's branch before those opened from it elsewhere", () => {
    const elsewhere = createPr({ repo: "org/other", number: 1, branch: "feat" });
    const otherBranch = createPr({ number: 2, branch: "other" });
    const own = createPr({ number: 3, branch: "feat", state: "merged" });
    const worktree = createWorktree({ branch: "feat", prs: [elsewhere, otherBranch, own] });
    expect(sortedPrs(worktree)).toEqual([own, otherBranch, elsewhere]);
    expect(rowPr(worktree)).toBe(own);
    expect(rowPr(createWorktree({ branch: "feat", prs: [elsewhere] }))).toBe(elsewhere);
  });
});
