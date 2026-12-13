import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import TopBar from "./TopBar.svelte";
import { fetchWorktreeArtifacts } from "./api";
import type { AppNotification, WorktreeInfo } from "./types";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  fetchWorktreeArtifacts: vi.fn(() => Promise.resolve([])),
}));

function createWorktree(branch: string, overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    project: "webmux",
    id: `wt-${branch}`,
    branch,
    label: null,
    archived: false,
    agent: "claude",
    mux: "✓",
    path: `/tmp/${branch}`,
    dir: `/tmp/${branch}`,
    dirty: false,
    unpushed: false,
    status: "running",
    elapsed: "1m",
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
    creating: false,
    creationPhase: null,
    source: "ui",
    oneshot: null,
    tabs: [],
    activeTabId: null,
    ...overrides,
  };
}

function renderTopBar(
  branch: string,
  overrides: Partial<WorktreeInfo> = {},
  onagentmodeswitched?: () => void,
): ReturnType<typeof render> {
  return render(TopBar, {
    props: {
      onagentmodeswitched,
      name: branch,
      worktree: createWorktree(branch, overrides),
      sshHost: "",
      ide: "cursor",
      linkedRepos: [],
      notificationHistory: [],
      unreadCount: 0,
      onclose: vi.fn(),
      onarchive: vi.fn(),
      onremove: vi.fn(),
      onsettings: vi.fn(),
      onCiClick: vi.fn(),
      onReviewsClick: vi.fn(),
    },
  });
}

describe("TopBar", () => {
  afterEach(cleanup);

  it("shows the Chat / Terminal toggle only for worktrees with an agent mode", () => {
    renderTopBar("feature/no-mode", {}, vi.fn());
    expect(screen.queryByRole("group", { name: "Agent mode" })).not.toBeInTheDocument();
    cleanup();
    renderTopBar("feature/chat", { agentMode: "chat" }, vi.fn());
    expect(screen.getByRole("group", { name: "Agent mode" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Chat" })).toHaveAttribute("aria-pressed", "true");
  });

  it("opens the PR url and selects the branch when a notification with a url is clicked", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const onnotificationselect = vi.fn();
    const notification: AppNotification = {
      id: 1,
      project: "webmux",
      worktreeId: "wt-pr-notif",
      branch: "feature/pr-notif",
      type: "pr_opened",
      message: "PR opened",
      url: "https://github.com/org/repo/pull/1",
      timestamp: Date.UTC(2026, 9, 31),
    };

    render(TopBar, {
      props: {
        name: "feature/pr-notif",
        worktree: createWorktree("feature/pr-notif"),
        sshHost: "",
        ide: "cursor",
        notificationHistory: [notification],
        onclose: vi.fn(),
        onarchive: vi.fn(),
        onremove: vi.fn(),
        onsettings: vi.fn(),
        onCiClick: vi.fn(),
        onReviewsClick: vi.fn(),
        onnotificationselect,
      },
    });

    await fireEvent.click(screen.getByTitle("Notifications"));
    await fireEvent.click(screen.getByRole("button", { name: /PR opened/ }));

    expect(open).toHaveBeenCalledWith("https://github.com/org/repo/pull/1", "_blank", "noopener,noreferrer");
    expect(onnotificationselect).toHaveBeenCalledWith(notification);
    open.mockRestore();
  });

  it("opens the bell when the clicked unread badge is removed during the click", async () => {
    render(TopBar, {
      props: {
        name: null,
        worktree: undefined,
        sshHost: "",
        ide: "cursor",
        notificationHistory: [
          {
            id: 1,
            project: "webmux",
            worktreeId: "wt-main",
            branch: "main",
            type: "agent_stopped",
            message: "Agent stopped",
            timestamp: 0,
          },
        ],
        unreadCount: 12,
        // App marks everything seen on open; Svelte flushes that (dropping the badge)
        // before the click reaches the window listener.
        onbellopen: () => screen.getByText("9+").remove(),
        onclose: vi.fn(),
        onarchive: vi.fn(),
        onremove: vi.fn(),
        onsettings: vi.fn(),
        onCiClick: vi.fn(),
        onReviewsClick: vi.fn(),
      },
    });

    await fireEvent.click(screen.getByText("9+"));

    expect(screen.getByText("Agent stopped")).toBeInTheDocument();
  });

  it("lists notifications of two projects that share an id", async () => {
    const base = {
      id: 1,
      worktreeId: "wt-main",
      branch: "main",
      type: "agent_stopped" as const,
      timestamp: Date.UTC(2026, 9, 31),
    };
    render(TopBar, {
      props: {
        name: null,
        worktree: undefined,
        sshHost: "",
        ide: "cursor",
        notificationHistory: [
          { ...base, project: "alpha", message: "Alpha stopped" },
          { ...base, project: "beta", message: "Beta stopped" },
        ],
        onclose: vi.fn(),
        onarchive: vi.fn(),
        onremove: vi.fn(),
        onsettings: vi.fn(),
        onCiClick: vi.fn(),
        onReviewsClick: vi.fn(),
      },
    });

    await fireEvent.click(screen.getByTitle("Notifications"));

    expect(screen.getByText("Alpha stopped")).toBeInTheDocument();
    expect(screen.getByText("Beta stopped")).toBeInTheDocument();
  });

  it("truncates worktree names longer than 30 characters in the header", () => {
    const branch = "feature/abcdefghijklmnopqrstuvwxyz-1234567890";

    renderTopBar(branch);

    const truncated = `${branch.slice(0, 27)}...`;
    const header = screen.getByText(truncated);

    expect(truncated).toHaveLength(30);
    expect(header).toHaveAttribute("title", branch);
  });

  it("shows short worktree names without truncation", () => {
    const branch = "feature/short-name";

    renderTopBar(branch);

    const header = screen.getByText(branch);

    expect(header).toHaveAttribute("title", branch);
  });

  it("shows workspace labels above the real branch name", () => {
    const branch = "feature/random-fallback";

    render(TopBar, {
      props: {
        name: branch,
        worktree: createWorktree(branch, { label: "Search ranking" }),
        sshHost: "",
        ide: "cursor",
        linkedRepos: [],
        notificationHistory: [],
        unreadCount: 0,
        onclose: vi.fn(),
        onarchive: vi.fn(),
        onremove: vi.fn(),
        oneditlabel: vi.fn(),
        onsettings: vi.fn(),
        onCiClick: vi.fn(),
        onReviewsClick: vi.fn(),
      },
    });

    expect(screen.getByText("Search ranking")).toBeInTheDocument();
    expect(screen.getByText(branch)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit workspace label" })).toBeInTheDocument();
  });

  it("renders the Linear badge as a link in the header", () => {
    const branch = "feature/linear-link";
    const linearIssue = {
      identifier: "ENG-42",
      url: "https://linear.app/example/issue/ENG-42",
      state: {
        name: "In Progress",
        color: "#5e6ad2",
        type: "started",
      },
    };

    renderTopBar(branch, { linearIssue });

    expect(screen.getByRole("link", { name: "ENG-42" })).toHaveAttribute("href", linearIssue.url);
  });

  it("uses the configured service URL in the header", () => {
    const url = "https://localhost:2100";

    renderTopBar("feature/service-url", {
      services: [{ name: "mappings-v2", port: 2100, running: true, url }],
    });

    expect(screen.getByRole("link", { name: "mappings-v2 :2100" })).toHaveAttribute("href", url);
  });

  it("does not render stale terminal state in the web top bar", () => {
    const branch = "feature/stale-terminal";

    render(TopBar, {
      props: {
        name: branch,
        worktree: createWorktree(branch, { agentTerminalStale: true }),
        sshHost: "",
        ide: "cursor",
        linkedRepos: [],
        notificationHistory: [],
        unreadCount: 0,
        onclose: vi.fn(),
        onarchive: vi.fn(),
        onremove: vi.fn(),
        onsettings: vi.fn(),
        onCiClick: vi.fn(),
        onReviewsClick: vi.fn(),
      },
    });

    expect(screen.queryByText("Terminal stale")).not.toBeInTheDocument();
  });

  it("keeps desktop PR badges inside a wrapping header container", () => {
    const branch = "feature/header-wrap";
    const { container } = renderTopBar(branch, {
      prs: [
        {
          repo: "origin",
          number: 42,
          state: "open",
          isDraft: false,
          reviewDecision: "none",
          url: "https://github.com/example/repo/pull/42",
          updatedAt: "2026-03-23T12:00:00.000Z",
          ciStatus: "success",
          ciChecks: [],
          comments: [],
        },
      ],
    });

    const badgeContainer = container.querySelector(".topbar-main-prs");
    const repoGroup = badgeContainer?.querySelector(".repo-group");

    expect(badgeContainer).not.toBeNull();
    expect(badgeContainer?.className).toContain("flex-1");
    expect(repoGroup).not.toBeNull();
    expect(repoGroup?.className).toContain("flex-wrap");
  });

  it("renders the artifacts button only when onartifactselect is passed", async () => {
    const props = {
      name: "feature/art",
      worktree: createWorktree("feature/art"),
      sshHost: "",
      ide: "cursor" as const,
      onclose: vi.fn(),
      onarchive: vi.fn(),
      onremove: vi.fn(),
      onsettings: vi.fn(),
      onCiClick: vi.fn(),
      onReviewsClick: vi.fn(),
    };
    render(TopBar, { props });
    expect(screen.queryByTitle("Artifacts")).toBeNull();
    cleanup();

    render(TopBar, { props: { ...props, onartifactselect: vi.fn() } });
    expect(screen.getByTitle("Artifacts")).toBeInTheDocument();
    await vi.waitFor(() => expect(fetchWorktreeArtifacts).toHaveBeenCalledWith("webmux", "wt-feature/art"));
  });

  it("does not refetch artifacts when the worktree snapshot is refreshed with the same id", async () => {
    vi.mocked(fetchWorktreeArtifacts).mockClear();
    const props = {
      name: "feature/art",
      worktree: createWorktree("feature/art"),
      sshHost: "",
      ide: "cursor" as const,
      onclose: vi.fn(),
      onarchive: vi.fn(),
      onremove: vi.fn(),
      onsettings: vi.fn(),
      onCiClick: vi.fn(),
      onReviewsClick: vi.fn(),
      onartifactselect: vi.fn(),
    };
    const { rerender } = render(TopBar, { props });
    await vi.waitFor(() => expect(fetchWorktreeArtifacts).toHaveBeenCalledTimes(1));

    await rerender({ ...props, worktree: createWorktree("feature/art", { elapsed: "2m" }) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchWorktreeArtifacts).toHaveBeenCalledTimes(1);
  });
});
