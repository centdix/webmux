import { describe, expect, it } from "vitest";
import type { WorktreeInfo } from "./types";
import { hasTerminalWindow, paneTabs, resolveWorktreeMainView } from "./agent-chat-layout";

function worktree(overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    project: "webmux",
    id: "wt-1",
    branch: "feature",
    label: null,
    archived: false,
    agent: "waiting",
    mux: "✓",
    path: "/repo/feature",
    dir: "/repo/feature",
    dirty: false,
    unpushed: false,
    status: "idle",
    elapsed: "1m",
    profile: null,
    agentName: "claude",
    agentLabel: "Claude",
    agentTerminalStale: false,
    agentMode: null,
    agentWaiting: false,
    services: [],
    paneCount: 1,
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

describe("resolveWorktreeMainView", () => {
  it("shows the ACP chat in chat mode, with or without a tmux window", () => {
    expect(resolveWorktreeMainView(worktree({ agentMode: "chat" }), false)).toBe("acp-chat");
    expect(resolveWorktreeMainView(worktree({ agentMode: "chat", mux: "" }), false)).toBe("acp-chat");
  });

  it("shows the terminal in terminal mode, even with the legacy chat setting on", () => {
    expect(resolveWorktreeMainView(worktree({ agentMode: "terminal" }), true)).toBe("terminal");
  });

  it("keeps the legacy paths for worktrees without a mode", () => {
    expect(resolveWorktreeMainView(worktree(), true)).toBe("legacy-chat");
    expect(resolveWorktreeMainView(worktree(), false)).toBe("terminal");
    expect(resolveWorktreeMainView(worktree({ mux: "" }), true)).toBe("closed");
  });

  it("shows creation first and nothing without a worktree", () => {
    expect(resolveWorktreeMainView(worktree({ agentMode: "chat", creating: true }), false)).toBe("creating");
    expect(resolveWorktreeMainView(undefined, false)).toBe("none");
  });
});

describe("hasTerminalWindow", () => {
  it("needs an open window with panes", () => {
    expect(hasTerminalWindow(worktree({ agentMode: "chat", paneCount: 2 }))).toBe(true);
    expect(hasTerminalWindow(worktree({ agentMode: "chat", paneCount: 0 }))).toBe(false);
    expect(hasTerminalWindow(worktree({ agentMode: "chat", mux: "", paneCount: 0 }))).toBe(false);
  });
});

describe("paneTabs", () => {
  it("numbers panes from 1", () => {
    expect(paneTabs(2)).toEqual([
      { index: 0, label: "1" },
      { index: 1, label: "2" },
    ]);
  });
});
