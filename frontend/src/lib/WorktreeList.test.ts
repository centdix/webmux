import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { createRawSnippet, type ComponentProps } from "svelte";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import WorktreeList from "./WorktreeList.svelte";
import type {
  PendingCreationInfo,
  PrEntry,
  ProjectListRows,
  ProjectSection,
  WorktreeInfo,
  WorktreeListRow,
} from "./types";

function createWorktree(branch: string, project = "webmux"): WorktreeInfo {
  return {
    project,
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
    linearIssue: {
      identifier: "ENG-42",
      url: "https://linear.app/example/issue/ENG-42",
      state: {
        name: "In Progress",
        color: "#5e6ad2",
        type: "started",
      },
    },
    jiraIssue: null,
    creating: false,
    creationPhase: null,
    tabs: [],
    activeTabId: null,
  };
}

function createPending(id: string): PendingCreationInfo {
  return {
    project: "webmux",
    id,
    profile: "default",
    agentName: "claude",
    agentLabel: "Claude Code",
    phase: "naming_branch",
  };
}

function createRow(worktree: WorktreeInfo, depth = 0): WorktreeListRow {
  return { kind: "worktree", worktree, depth };
}

function rowsOf(
  active: WorktreeInfo[],
  archived: WorktreeInfo[] = [],
  unmanaged: WorktreeInfo[] = [],
): ProjectListRows {
  return {
    active: active.map((worktree) => createRow(worktree)),
    unmanaged: unmanaged.map((worktree) => createRow(worktree)),
    archived: archived.map((worktree) => createRow(worktree)),
  };
}

function createPr(overrides: Partial<PrEntry> = {}): PrEntry {
  return {
    repo: "org/repo",
    number: 7,
    state: "open",
    url: "https://github.com/org/repo/pull/7",
    updatedAt: "",
    ciStatus: "success",
    ciChecks: [],
    comments: [],
    isDraft: false,
    reviewDecision: "none",
    ...overrides,
  };
}

type ListProps = ComponentProps<typeof WorktreeList>;
/** The list's props, with those of its single project's section at the top level. */
type ListOverrides = Partial<Omit<ListProps, "sections">> & Partial<ProjectSection>;

function createSection(overrides: Partial<ProjectSection> = {}): ProjectSection {
  return {
    prefix: "webmux",
    name: "webmux",
    initials: "WE",
    tint: "",
    needsYou: 0,
    running: false,
    error: null,
    rows: rowsOf([]),
    open: true,
    showUnmanaged: false,
    showArchived: false,
    ...overrides,
  };
}

function listProps({ rows, error, open, showUnmanaged, showArchived, ...overrides }: ListOverrides = {}): ListProps {
  const section = createSection({
    rows: rows ?? rowsOf([]),
    error: error ?? null,
    open: open ?? true,
    showUnmanaged: showUnmanaged ?? false,
    showArchived: showArchived ?? false,
  });
  return {
    sections: [section],
    current: "webmux",
    query: "",
    selected: null,
    removing: new Set<string>(),
    initializing: new Set<string>(),
    archiving: new Set<string>(),
    notified: new Set<string>(),
    favorites: new Set<string>(),
    nativeDrag: true,
    onselect: vi.fn(),
    ontoggleproject: vi.fn(),
    ontoggleunmanaged: vi.fn(),
    ontogglearchived: vi.fn(),
    onretry: vi.fn(),
    oncreate: vi.fn(),
    onopen: vi.fn(),
    onclose: vi.fn(),
    onarchive: vi.fn(),
    oncreatesubworktree: vi.fn(),
    onremove: vi.fn(),
    oneditlabel: vi.fn(),
    oneditprofile: vi.fn(),
    ontogglefavorite: vi.fn(),
    onmoveproject: vi.fn(),
    onmoveworktree: vi.fn(),
    projectActions: createRawSnippet(() => ({ render: () => "<span></span>" })),
    ...overrides,
  };
}

function renderList(overrides: ListOverrides = {}): {
  rerender: (overrides: ListOverrides) => Promise<void>;
} {
  const { rerender } = render(WorktreeList, { props: listProps(overrides) });
  return { rerender: (next) => rerender(listProps({ ...overrides, ...next })) };
}

function row(name: string): HTMLElement {
  return screen.getByRole("button", { name: new RegExp(`^${name}\\b`) });
}

async function openRowMenu(name: string): Promise<HTMLElement> {
  await fireEvent.contextMenu(row(name));
  return screen.getByRole("menu", { name });
}

describe("WorktreeList", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows the ⋯ actions button on every row, selected or not", () => {
    renderList({
      rows: rowsOf([createWorktree("feature/a"), createWorktree("feature/b")]),
      selected: { project: "webmux", id: "wt-feature/b" },
    });

    expect(screen.getByRole("button", { name: "Actions for feature/a" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Actions for feature/b" })).toBeInTheDocument();
    expect(row("feature/b")).toHaveAttribute("aria-current", "true");
    expect(row("feature/a")).not.toHaveAttribute("aria-current");
  });

  it("reports a row's new place when dropped on another, and a project's on another project", async () => {
    const onmoveworktree = vi.fn();
    const onmoveproject = vi.fn();
    render(WorktreeList, {
      props: {
        ...listProps({ onmoveworktree, onmoveproject }),
        sections: [
          createSection({ rows: rowsOf([createWorktree("a"), createWorktree("b"), createWorktree("c")]) }),
          createSection({ prefix: "docs", name: "docs", rows: rowsOf([createWorktree("d", "docs")]) }),
        ],
      },
    });
    const item = (name: string) => row(name).closest("li")!;

    await fireEvent.dragStart(item("a"));
    await fireEvent.dragOver(row("d"));
    await fireEvent.drop(row("d"));
    expect(onmoveworktree).not.toHaveBeenCalled();

    await fireEvent.dragStart(item("a"));
    await fireEvent.dragOver(row("b"));
    await fireEvent.drop(row("b"));
    expect(onmoveworktree.mock.calls).toEqual([[["webmux:wt-b", "webmux:wt-a", "webmux:wt-c"], "webmux:wt-a"]]);
    expect(onmoveproject).not.toHaveBeenCalled();

    await fireEvent.dragStart(row("docs"));
    await fireEvent.dragOver(row("b"));
    await fireEvent.drop(row("b"));
    expect(onmoveproject.mock.calls).toEqual([[["docs", "webmux"], "docs"]]);
    expect(onmoveworktree).toHaveBeenCalledTimes(1);
  });

  it("moves a row dragged from a long press, but not one swiped to scroll", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const onmoveworktree = vi.fn();
    renderList({
      rows: rowsOf([createWorktree("a"), createWorktree("b"), createWorktree("c")]),
      nativeDrag: false,
      onmoveworktree,
    });
    // The test DOM has no layout.
    document.elementFromPoint = () => row("b");
    onTestFinished(() => void Reflect.deleteProperty(document, "elementFromPoint"));
    const at = (clientY: number) => ({ touches: [{ clientX: 50, clientY }] });

    await fireEvent.touchStart(row("a"), at(100));
    expect(await fireEvent.touchMove(row("a"), at(140))).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    await fireEvent.touchEnd(row("a"));
    expect(onmoveworktree).not.toHaveBeenCalled();

    await fireEvent.touchStart(row("a"), at(100));
    await vi.advanceTimersByTimeAsync(1000);
    // Prevented, or the browser would scroll, then click the row.
    expect(await fireEvent.touchMove(row("a"), at(140))).toBe(false);
    expect(await fireEvent.touchEnd(row("a"))).toBe(false);
    expect(onmoveworktree.mock.calls).toEqual([[["webmux:wt-b", "webmux:wt-a", "webmux:wt-c"], "webmux:wt-a"]]);
  });

  it("removes from the ⋯ menu without selecting the row", async () => {
    const onselect = vi.fn();
    const onremove = vi.fn();
    renderList({
      rows: rowsOf([createWorktree("feature/list-actions")]),
      selected: { project: "webmux", id: "wt-feature/list-actions" },
      onselect,
      onremove,
    });

    await fireEvent.click(screen.getByRole("button", { name: "Actions for feature/list-actions" }));
    await fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Remove" }));

    expect(onremove).toHaveBeenCalledWith({ project: "webmux", id: "wt-feature/list-actions" });
    expect(onselect).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("opens the row's context menu on right-click, with every row action", async () => {
    const onarchive = vi.fn();
    renderList({ rows: rowsOf([createWorktree("feature/menu-actions")]), onarchive });

    const menu = await openRowMenu("feature/menu-actions");
    const labels = within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent?.trim());
    expect(labels).toEqual([
      "Close",
      "Add to favorites",
      "Edit label…",
      "Change profile…",
      "Create sub-worktree",
      "Archive",
      "Remove",
    ]);

    await fireEvent.click(within(menu).getByRole("menuitem", { name: "Archive" }));
    expect(onarchive).toHaveBeenCalledWith({ project: "webmux", id: "wt-feature/menu-actions" });
  });

  it("drops the menu when its row leaves the list, so it does not come back with it", async () => {
    const rows = rowsOf([createWorktree("feature/a"), createWorktree("feature/b")]);
    const { rerender } = renderList({ rows });

    await openRowMenu("feature/a");
    await rerender({ rows: rowsOf([createWorktree("feature/b")]) });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    await rerender({ rows });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("keys rows by worktree id, so a row keeps its element when only its branch changes", async () => {
    const before = { ...createWorktree("feature/a"), id: "wt-stable" };
    const { rerender } = renderList({ rows: rowsOf([before]) });
    const element = row("feature/a");

    await rerender({ rows: rowsOf([{ ...before, branch: "feature/renamed" }]) });

    expect(row("feature/renamed")).toBe(element);
  });

  it("shows a creation still naming its branch as a row that cannot be selected and has no actions", async () => {
    const onselect = vi.fn();
    renderList({
      rows: { active: [{ kind: "pending", pending: createPending("wt-new"), depth: 0 }], unmanaged: [], archived: [] },
      onselect,
    });

    const button = screen.getByRole("button", { name: "Naming branch…" });
    expect(button).toBeDisabled();
    expect(button.getAttribute("title")).toBe("Claude Code · default\nNaming branch…");
    expect(button.querySelector('[data-attention="creating"]')).not.toBeNull();
    expect(screen.queryByRole("button", { name: /^Actions for/ })).not.toBeInTheDocument();
    expect(screen.queryByText("No worktrees yet.")).not.toBeInTheDocument();

    await fireEvent.click(button);
    await fireEvent.contextMenu(button);

    expect(onselect).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("keeps a pending row's elements when its worktree arrives under the same id", async () => {
    const { rerender } = renderList({
      rows: { active: [{ kind: "pending", pending: createPending("wt-new"), depth: 0 }], unmanaged: [], archived: [] },
    });
    const pendingButton = screen.getByRole("button", { name: "Naming branch…" });
    const pendingItem = pendingButton.closest("li");

    await rerender({
      rows: rowsOf([
        { ...createWorktree("fix-login"), id: "wt-new", creating: true, creationPhase: "creating_worktree" },
      ]),
    });

    const button = screen.getByRole("button", { name: "Creating worktree…" });
    expect(button).toBe(pendingButton);
    expect(button.closest("li")).toBe(pendingItem);
    expect(button).not.toBeDisabled();
    expect(pendingItem?.dataset.worktreeKey).toBe("webmux:wt-new");
  });

  it("opens at the pointer on right-click and under the row from the keyboard, keeping inside the viewport", async () => {
    renderList({ rows: rowsOf([createWorktree("feature/kbd")]) });
    vi.spyOn(row("feature/kbd"), "getBoundingClientRect").mockReturnValue(new DOMRect(30, 80, 200, 20));

    await fireEvent.contextMenu(row("feature/kbd"), { button: 2, clientX: 200, clientY: 300 });
    const menu = screen.getByRole("menu", { name: "feature/kbd" });
    expect(menu.style.left).toBe("200px");
    expect(menu.style.top).toBe("300px");

    const innerWidth = window.innerWidth;
    window.innerWidth = 150;
    await fireEvent(window, new Event("resize"));
    expect(menu.style.left).toBe("146px");
    window.innerWidth = innerWidth;

    await fireEvent.keyDown(document, { key: "Escape" });
    await fireEvent.contextMenu(row("feature/kbd"), { button: 0, shiftKey: true });
    expect(screen.getByRole("menu").style.left).toBe("30px");
    expect(screen.getByRole("menu").style.top).toBe("102px");
  });

  it("moves through the menu with the arrow keys and gives the focus back on Escape", async () => {
    renderList({ rows: rowsOf([{ ...createWorktree("feature/keys"), creating: true }]) });
    const creatingRow = screen.getByRole("button", { name: "Creating…" });
    creatingRow.focus();

    await fireEvent.contextMenu(creatingRow);
    const menu = screen.getByRole("menu", { name: "feature/keys" });
    expect(within(menu).getByText("feature/keys")).toHaveAttribute("role", "presentation");
    // Creating disables Close: focus starts on the first enabled item.
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Add to favorites" }));
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Edit label…" }));
    await fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Remove" }));
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Add to favorites" }));
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Remove" }));
    await fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Add to favorites" }));

    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(creatingRow);
  });

  it("closes the ⋯ menu on a second click of ⋯", async () => {
    renderList({
      rows: rowsOf([createWorktree("feature/toggle")]),
      selected: { project: "webmux", id: "wt-feature/toggle" },
    });
    const more = screen.getByRole("button", { name: "Actions for feature/toggle" });

    await fireEvent.click(more);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(more).toHaveAttribute("aria-expanded", "true");
    await fireEvent.click(more);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(more).toHaveAttribute("aria-expanded", "false");
  });

  it("offers Open instead of Close on a closed worktree", async () => {
    const onopen = vi.fn();
    renderList({ rows: rowsOf([{ ...createWorktree("feature/closed"), mux: "" }]), onopen });

    const menu = await openRowMenu("feature/closed");
    expect(within(menu).queryByRole("menuitem", { name: "Close" })).not.toBeInTheDocument();
    await fireEvent.click(within(menu).getByRole("menuitem", { name: "Open" }));

    expect(onopen).toHaveBeenCalledWith({ project: "webmux", id: "wt-feature/closed" });
  });

  it("acts on the row's own project from the menu", async () => {
    const oncreatesubworktree = vi.fn();
    const oneditlabel = vi.fn();
    renderList({ rows: rowsOf([createWorktree("feature/sub-base", "images")]), oncreatesubworktree, oneditlabel });

    await fireEvent.click(
      within(await openRowMenu("feature/sub-base")).getByRole("menuitem", { name: "Create sub-worktree" }),
    );
    await fireEvent.click(within(await openRowMenu("feature/sub-base")).getByRole("menuitem", { name: "Edit label…" }));

    const ref = { project: "images", id: "wt-feature/sub-base" };
    expect(oncreatesubworktree).toHaveBeenCalledWith(ref);
    expect(oneditlabel).toHaveBeenCalledWith(ref);
  });

  it("toggles favorites from the menu and marks favorite rows with a star", async () => {
    const ontogglefavorite = vi.fn();
    renderList({
      rows: rowsOf([createWorktree("feature/fav"), createWorktree("feature/plain")]),
      favorites: new Set<string>(["webmux:wt-feature/fav"]),
      ontogglefavorite,
    });

    expect(within(row("feature/fav")).getByText("★")).toBeInTheDocument();
    expect(within(row("feature/plain")).queryByText("★")).not.toBeInTheDocument();

    await fireEvent.click(
      within(await openRowMenu("feature/fav")).getByRole("menuitem", { name: "Remove from favorites" }),
    );
    expect(ontogglefavorite).toHaveBeenCalledWith({ project: "webmux", id: "wt-feature/fav" });
    await fireEvent.click(
      within(await openRowMenu("feature/plain")).getByRole("menuitem", { name: "Add to favorites" }),
    );
    expect(ontogglefavorite).toHaveBeenCalledWith({ project: "webmux", id: "wt-feature/plain" });
  });

  it("disables a row and its actions while it is being removed", () => {
    renderList({
      rows: rowsOf([createWorktree("feature/list-removing")]),
      selected: { project: "webmux", id: "wt-feature/list-removing" },
      removing: new Set(["webmux:wt-feature/list-removing"]),
    });

    expect(row("feature/list-removing")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Actions for feature/list-removing" })).toBeDisabled();
  });

  it("disables the archive action while the row is archiving", async () => {
    renderList({
      rows: rowsOf([createWorktree("feature/archiving")]),
      archiving: new Set<string>(["webmux:wt-feature/archiving"]),
    });

    expect(within(await openRowMenu("feature/archiving")).getByRole("menuitem", { name: "Archive" })).toBeDisabled();
  });

  it("names a row by its label, keeping the branch in its tooltip", () => {
    renderList({ rows: rowsOf([{ ...createWorktree("feature/random-fallback"), label: "Search ranking" }]) });

    const button = row("Search ranking");
    expect(button.getAttribute("title")).toContain("feature/random-fallback");
    expect(screen.queryByText("feature/random-fallback")).not.toBeInTheDocument();
  });

  it("names a row by its creation phase while it is being created, keeping the branch in its tooltip", () => {
    renderList({
      rows: rowsOf([{ ...createWorktree("feature/new"), creating: true, creationPhase: "running_post_create_hook" }]),
    });

    const button = screen.getByRole("button", { name: "Running post-create hook…" });
    expect(button.getAttribute("title")).toContain("feature/new");
    expect(screen.queryByText("feature/new")).not.toBeInTheDocument();
  });

  it("shows one status glyph per row, the most urgent state first", () => {
    renderList({
      rows: rowsOf([
        { ...createWorktree("feature/waiting"), agent: "waiting" },
        { ...createWorktree("feature/unread"), agent: "done" },
        { ...createWorktree("feature/closed"), mux: "" },
        { ...createWorktree("feature/creating"), creating: true },
      ]),
      notified: new Set(["webmux:wt-feature/unread"]),
    });

    const attentions = screen
      .getAllByRole("button")
      .filter((button) => !button.hasAttribute("aria-label"))
      .map((button) => button.querySelector("[data-attention]")?.getAttribute("data-attention"));
    expect(attentions).toEqual(["waiting", "unread", "closed", "creating"]);
  });

  it("marks every PR with its state only", () => {
    renderList({
      rows: rowsOf([
        { ...createWorktree("feature/failing"), prs: [createPr({ ciStatus: "failed" })] },
        { ...createWorktree("feature/draft"), prs: [createPr({ isDraft: true })] },
        { ...createWorktree("feature/merged"), prs: [createPr({ state: "merged" })] },
        createWorktree("feature/none"),
      ]),
    });

    expect(row("feature/failing").querySelector("[data-pr-state]")).toHaveAttribute("data-pr-state", "open");
    expect(row("feature/draft").querySelector("[data-pr-state]")).toHaveAttribute("data-pr-state", "draft");
    expect(row("feature/merged").querySelector("[data-pr-state]")).toHaveAttribute("data-pr-state", "merged");
    expect(row("feature/none").querySelector("[data-pr-state]")).toBeNull();
  });

  it("nests sub-worktrees under their parent", () => {
    render(WorktreeList, {
      props: listProps({
        rows: {
          active: [createRow(createWorktree("main")), createRow(createWorktree("feature/child"), 1)],
          unmanaged: [],
          archived: [],
        },
      }),
    });

    expect(row("feature/child").style.paddingLeft).toBe("20px");
    expect(row("main").style.paddingLeft).toBe("6px");
  });

  it("folds archived worktrees at the bottom and unfolds them on demand", async () => {
    const ontogglearchived = vi.fn();
    const { rerender } = renderList({
      rows: rowsOf([createWorktree("feature/active")], [{ ...createWorktree("feature/old"), archived: true }]),
      ontogglearchived,
    });

    const toggle = screen.getByRole("button", { name: /Archived \(1\)/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("feature/old")).not.toBeInTheDocument();
    await fireEvent.click(toggle);
    expect(ontogglearchived).toHaveBeenCalledExactlyOnceWith("webmux");

    await rerender({ showArchived: true });
    expect(
      within(screen.getByRole("list", { name: "Archived worktrees" })).getByText("feature/old"),
    ).toBeInTheDocument();
  });

  it("folds worktrees created outside webmux above the archived ones and unfolds them on demand", async () => {
    const ontoggleunmanaged = vi.fn();
    const { rerender } = renderList({
      rows: rowsOf(
        [createWorktree("feature/active")],
        [{ ...createWorktree("feature/old"), archived: true }],
        [{ ...createWorktree("external"), id: "u-0123456789abcdef", managed: false }],
      ),
      ontoggleunmanaged,
    });

    const toggle = screen.getByRole("button", { name: /Unmanaged \(1\)/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle.compareDocumentPosition(screen.getByRole("button", { name: /Archived \(1\)/ }))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(screen.queryByText("external")).not.toBeInTheDocument();
    await fireEvent.click(toggle);
    expect(ontoggleunmanaged).toHaveBeenCalledExactlyOnceWith("webmux");

    await rerender({ showUnmanaged: true });
    expect(within(screen.getByRole("list", { name: "Unmanaged worktrees" })).getByText("external")).toBeInTheDocument();
  });

  it("still offers a new worktree when the project only has worktrees created outside webmux", () => {
    renderList({ rows: rowsOf([], [], [{ ...createWorktree("main"), id: "u-0123456789abcdef", managed: false }]) });

    expect(screen.getByText("No webmux worktrees yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New worktree" })).toBeInTheDocument();
  });

  it("shows the project's load error with a Retry", async () => {
    const onretry = vi.fn();
    renderList({ rows: rowsOf([createWorktree("stale")]), error: "git exploded", onretry });

    expect(screen.getByText("Couldn't load worktrees")).toBeInTheDocument();
    expect(screen.getByText("git exploded")).toBeInTheDocument();
    expect(screen.getByText("stale")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onretry).toHaveBeenCalledTimes(1);
  });

  it("offers a new worktree when the project has none", async () => {
    const oncreate = vi.fn();
    renderList({ oncreate });

    expect(screen.getByText("No worktrees yet.")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "New worktree" }));
    expect(oncreate).toHaveBeenCalledExactlyOnceWith("webmux");
  });

  it("says when a search matches nothing active", () => {
    renderList({ query: "zzz", rows: rowsOf([], [{ ...createWorktree("zzz-old"), archived: true }]) });

    expect(screen.getByText('No active matches for "zzz".')).toBeInTheDocument();
  });

  describe("with several projects", () => {
    const images = createSection({
      prefix: "images",
      name: "images",
      rows: rowsOf([createWorktree("feature/img", "images")]),
    });
    const webmux = createSection({ rows: rowsOf([createWorktree("feature/web")]) });

    function renderSections(sections: ProjectSection[], overrides: ListOverrides = {}): ListProps {
      const props = { ...listProps(overrides), sections };
      render(WorktreeList, { props });
      return props;
    }

    it("groups the rows under their project's header, hiding those of a collapsed one", async () => {
      const { ontoggleproject } = renderSections([webmux, { ...images, open: false }]);

      expect(within(screen.getByRole("region", { name: "webmux" })).getByText("feature/web")).toBeInTheDocument();
      expect(screen.queryByText("feature/img")).not.toBeInTheDocument();
      const header = screen.getByRole("button", { name: "images" });
      expect(header).toHaveAttribute("aria-expanded", "false");
      await fireEvent.click(header);
      expect(ontoggleproject).toHaveBeenCalledExactlyOnceWith("images");
    });

    it("marks the current project's header only while no row shows the selection", () => {
      const selected = { project: "images", id: "wt-feature/img" };
      renderSections([webmux, images], { current: "images", selected });
      expect(screen.getByRole("button", { name: "images" })).not.toHaveAttribute("aria-current");
      cleanup();

      renderSections([webmux, { ...images, open: false }], { current: "images", selected });
      expect(screen.getByRole("button", { name: "images" })).toHaveAttribute("aria-current", "true");
      expect(screen.getByRole("button", { name: "webmux" })).not.toHaveAttribute("aria-current");
    });

    it("says once that a search matches nothing in any project", () => {
      renderSections([], { query: "zzz" });

      expect(screen.getByText('No matches for "zzz".')).toBeInTheDocument();
    });
  });
});
