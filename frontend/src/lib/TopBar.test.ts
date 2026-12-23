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
    managed: true,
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
    jiraIssue: null,
    creating: false,
    creationPhase: null,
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

  it("shows long worktree names in full, truncated by CSS", () => {
    const branch = "feature/abcdefghijklmnopqrstuvwxyz-1234567890";

    renderTopBar(branch);

    const header = screen.getByText(branch);
    expect(header).toHaveAttribute("title", branch);
    expect(header.className).toContain("truncate");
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

  it("opens the Linear issue from the worktree menu", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const linearIssue = {
      identifier: "ENG-42",
      url: "https://linear.app/example/issue/ENG-42",
      state: { name: "In Progress", color: "#5e6ad2", type: "started" },
    };

    renderTopBar("feature/linear-link", { linearIssue });
    expect(screen.queryByText("ENG-42")).not.toBeInTheDocument();

    await fireEvent.click(screen.getByTitle("Worktree"));
    await fireEvent.click(screen.getByRole("button", { name: "Open ENG-42 in Linear" }));

    expect(open).toHaveBeenCalledWith(linearIssue.url, "_blank", "noopener,noreferrer");
    open.mockRestore();
  });

  it("links to the Jira ticket and shows its status, unless the server does not know it", () => {
    const url = "https://example.atlassian.net/browse/ENG-42";

    renderTopBar("ENG-42-fix", {
      jiraIssue: { key: "ENG-42", url, status: { name: "In Progress", category: "indeterminate" } },
    });
    const link = screen.getByRole("link", { name: "Jira ENG-42 In Progress" });
    expect(link).toHaveAttribute("href", url);
    expect(link).toHaveAttribute("title", "Open ENG-42 in Jira");
    cleanup();

    renderTopBar("my-fix", { jiraIssue: { key: "ENG-42", url, status: null } });
    expect(screen.getByRole("link", { name: "Jira ENG-42" })).toHaveAttribute("href", url);
  });

  it("keeps a Linear issue and a Jira ticket with the same key apart", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const linearUrl = "https://linear.app/example/issue/ENG-42";
    const jiraUrl = "https://example.atlassian.net/browse/ENG-42";

    renderTopBar("eng-42-fix", {
      linearIssue: { identifier: "ENG-42", url: linearUrl, state: { name: "Todo", color: "#e2e2e2", type: "backlog" } },
      jiraIssue: { key: "ENG-42", url: jiraUrl, status: null },
    });
    expect(screen.getByRole("link", { name: "Jira ENG-42" })).toHaveAttribute("href", jiraUrl);
    await fireEvent.click(screen.getByTitle("Worktree"));
    await fireEvent.click(screen.getByRole("button", { name: "Open ENG-42 in Linear" }));

    expect(open).toHaveBeenCalledWith(linearUrl, "_blank", "noopener,noreferrer");
    open.mockRestore();
  });

  it("runs close, archive and remove from the worktree menu", async () => {
    const onclose = vi.fn();
    const onarchive = vi.fn();
    const onremove = vi.fn();
    render(TopBar, {
      props: {
        name: "feature/menu",
        worktree: createWorktree("feature/menu"),
        sshHost: "",
        ide: "cursor",
        onclose,
        onarchive,
        onremove,
        onsettings: vi.fn(),
        onCiClick: vi.fn(),
        onReviewsClick: vi.fn(),
      },
    });

    for (const [label, fn] of [
      ["Close window", onclose],
      ["Archive", onarchive],
      ["Remove worktree…", onremove],
    ] as const) {
      await fireEvent.click(screen.getByTitle("Worktree"));
      await fireEvent.click(screen.getByRole("button", { name: label }));
      expect(fn).toHaveBeenCalledOnce();
    }
  });

  it("shows the editor button on desktop and moves it into the menu on mobile", async () => {
    renderTopBar("feature/ide");
    expect(screen.getByTitle("Open in Cursor")).toHaveAttribute("href", expect.stringContaining("/tmp/feature/ide"));
    cleanup();

    render(TopBar, {
      props: {
        name: "feature/ide",
        worktree: createWorktree("feature/ide"),
        sshHost: "",
        ide: "cursor",
        isMobile: true,
        onclose: vi.fn(),
        onarchive: vi.fn(),
        onremove: vi.fn(),
        onsettings: vi.fn(),
        onCiClick: vi.fn(),
        onReviewsClick: vi.fn(),
      },
    });
    expect(screen.queryByTitle("Open in Cursor")).not.toBeInTheDocument();
    await fireEvent.click(screen.getByTitle("Worktree"));
    expect(screen.getByRole("link", { name: "Open in Cursor" })).toBeInTheDocument();
  });

  it("lists services in a dropdown using the configured service URL", async () => {
    const url = "https://localhost:2100";

    renderTopBar("feature/service-url", {
      services: [
        { name: "mappings-v2", port: 2100, running: true, url },
        { name: "worker", port: 2101, running: false },
      ],
    });

    expect(screen.queryByRole("link", { name: /mappings-v2/ })).not.toBeInTheDocument();
    await fireEvent.click(screen.getByTitle("Services"));

    expect(screen.getByRole("link", { name: /mappings-v2/ })).toHaveAttribute("href", url);
    expect(screen.getByText("stopped")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /worker/ })).not.toBeInTheDocument();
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

  it("opens the PR directly and CI checks and comments from their own segments", async () => {
    const onCiClick = vi.fn();
    const onReviewsClick = vi.fn();
    const pr = {
      repo: "",
      number: 42,
      state: "open" as const,
      isDraft: false,
      reviewDecision: "approved" as const,
      url: "https://github.com/example/repo/pull/42",
      updatedAt: "2026-03-23T12:00:00.000Z",
      ciStatus: "success" as const,
      ciChecks: [{ name: "test", status: "success" as const, url: null, jobId: null }],
      comments: [{ type: "comment" as const, author: "a", body: "b", createdAt: "2026-03-23T12:00:00.000Z" }],
    };
    render(TopBar, {
      props: {
        name: "feature/pr",
        worktree: createWorktree("feature/pr", {
          prs: [
            {
              ...pr,
              repo: "example/api",
              number: 42,
              url: "https://github.com/example/api/pull/42",
              reviewDecision: "none" as const,
              ciChecks: [],
              comments: [],
            },
            pr,
          ],
        }),
        sshHost: "",
        ide: "cursor",
        onclose: vi.fn(),
        onarchive: vi.fn(),
        onremove: vi.fn(),
        onsettings: vi.fn(),
        onCiClick,
        onReviewsClick,
      },
    });

    expect(screen.getByTitle("Open PR #42")).toHaveAttribute("href", pr.url);
    expect(screen.getByText("api#42").closest("a")).toHaveAttribute("title", "Open example/api #42");
    expect(screen.getAllByText(/#42$/).map((ref) => ref.textContent)).toEqual(["#42", "api#42"]);
    expect(screen.getByTitle("PR approved")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "View CI checks for PR #42" }));
    expect(onCiClick).toHaveBeenCalledWith(pr);
    await fireEvent.click(screen.getByRole("button", { name: "Review 1 comments for PR #42" }));
    expect(onReviewsClick).toHaveBeenCalledWith(pr);
  });

  it("lists the PR's gh stack, top layer first, from its stack segment", async () => {
    const layer = (number: number, branch: string, state: "open" | "merged") => ({
      branch,
      number,
      url: `https://github.com/example/repo/pull/${number}`,
      state,
      isDraft: false,
      reviewDecision: "none" as const,
      ciStatus: "none" as const,
    });
    renderTopBar("top", {
      prs: [
        {
          repo: "",
          number: 3,
          state: "open",
          isDraft: false,
          reviewDecision: "none",
          url: "https://github.com/example/repo/pull/3",
          updatedAt: "2026-03-23T12:00:00.000Z",
          ciStatus: "none",
          ciChecks: [],
          comments: [],
          stack: { number: 40, layers: [layer(1, "base", "merged"), layer(2, "mid", "open"), layer(3, "top", "open")] },
        },
      ],
    });

    const toggle = screen.getByRole("button", { name: "Show the stack of PR #3" });
    expect(toggle).toHaveTextContent("3/3");
    await fireEvent.click(toggle);

    const menu = screen.getByRole("menu", { name: "Stack #40" });
    // The scrolling row of PRs masks its edges, which would hide the menu.
    expect(toggle.closest(".topbar-actions-scroll")).not.toBeNull();
    expect(menu.closest(".topbar-actions-scroll")).toBeNull();
    expect(menu).toContainElement(document.activeElement as HTMLElement);
    const items = Array.from(menu.querySelectorAll("a"));
    expect(items.map((a) => a.getAttribute("href"))).toEqual(
      [3, 2, 1].map((n) => `https://github.com/example/repo/pull/${n}`),
    );
    expect(items[0]).toHaveAttribute("target", "_blank");
    expect(items[0].querySelector("[aria-current]")).not.toBeNull();
    expect(items[1].querySelector("[aria-current]")).toBeNull();

    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(toggle).toHaveFocus();
  });

  it("shows no stack segment for a PR outside a stack", () => {
    renderTopBar("solo", {
      prs: [
        {
          repo: "",
          number: 9,
          state: "open",
          isDraft: false,
          reviewDecision: "none",
          url: "https://github.com/example/repo/pull/9",
          updatedAt: "2026-03-23T12:00:00.000Z",
          ciStatus: "none",
          ciChecks: [],
          comments: [],
        },
      ],
    });
    expect(screen.queryByRole("button", { name: /Show the stack/ })).not.toBeInTheDocument();
  });

  it("labels draft PRs in the link title", () => {
    renderTopBar("feature/draft", {
      prs: [
        {
          repo: "",
          number: 5,
          state: "open",
          isDraft: true,
          reviewDecision: "none",
          url: "https://github.com/example/repo/pull/5",
          updatedAt: "2026-03-23T12:00:00.000Z",
          ciStatus: "none",
          ciChecks: [],
          comments: [],
        },
      ],
    });
    expect(screen.getByTitle("Open draft PR #5")).toBeInTheDocument();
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

  it("opens the changes of a clean, pushed branch", async () => {
    const ondirtyclick = vi.fn();
    render(TopBar, {
      props: {
        name: "feature/clean",
        linkedRepos: [],
        notificationHistory: [],
        worktree: createWorktree("feature/clean"),
        isMobile: false,
        sshHost: "",
        ide: "cursor",
        onclose: vi.fn(),
        onarchive: vi.fn(),
        onremove: vi.fn(),
        onsettings: vi.fn(),
        onCiClick: vi.fn(),
        onReviewsClick: vi.fn(),
        ondirtyclick,
      },
    });
    await fireEvent.click(screen.getByTitle("Review the changes of this branch"));
    expect(ondirtyclick).toHaveBeenCalledOnce();
  });

  it("gives every top bar control the same height and radius", () => {
    const worktree = createWorktree("feature/aligned", {
      agentMode: "chat",
      dirty: true,
      services: [{ name: "web", port: 3000, running: true }],
      jiraIssue: { key: "ENG-9", url: "https://example.atlassian.net/browse/ENG-9", status: null },
      prs: [
        {
          repo: "",
          number: 9,
          state: "open",
          isDraft: false,
          reviewDecision: "none",
          url: "https://github.com/example/repo/pull/9",
          updatedAt: "2026-03-23T12:00:00.000Z",
          ciStatus: "success",
          ciChecks: [{ name: "test", status: "success", url: null, jobId: null }],
          comments: [],
        },
      ],
    });
    render(TopBar, {
      props: {
        name: "feature/aligned",
        worktree,
        sshHost: "",
        ide: "cursor",
        onclose: vi.fn(),
        onarchive: vi.fn(),
        onremove: vi.fn(),
        onsettings: vi.fn(),
        onCiClick: vi.fn(),
        onReviewsClick: vi.fn(),
        onartifactselect: vi.fn(),
        onagentmodeswitched: vi.fn(),
      },
    });

    const controls = [
      screen.getByTitle("Uncommitted changes — open diff"),
      screen.getByTitle("Open PR #9").parentElement,
      screen.getByTitle("Open ENG-9 in Jira"),
      screen.getByTitle("Services"),
      screen.getByTitle("Open in Cursor"),
      screen.getByTitle("Artifacts"),
      screen.getByTitle("Notifications"),
      screen.getByTitle("Worktree"),
      screen.getByRole("group", { name: "Agent mode" }),
    ];
    for (const control of controls) {
      expect(control).toHaveClass("h-8", "rounded-lg");
    }
  });
});
