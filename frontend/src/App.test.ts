import { cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type {
  AppConfig,
  CreateWorktreeResponse,
  TmuxTarget,
  AppNotification,
  PendingCreationInfo,
  JiraIssue,
  JiraIssuesResponse,
  LinearIssue,
  LinearIssuesResponse,
  ProjectWorktreeList,
  ToastInput,
  WorktreeArtifact,
  WorktreeInfo,
} from "./lib/types";

const { MockFitAddon, MockTerminal, MockWebSocket } = vi.hoisted(() => {
  class MockFitAddon {
    static instances: MockFitAddon[] = [];

    fit = vi.fn();

    constructor() {
      MockFitAddon.instances.push(this);
    }
  }

  class MockTerminal {
    static instances: MockTerminal[] = [];

    options: { theme?: unknown } = {};
    cols = 80;
    rows = 24;
    modes = { mouseTrackingMode: "none" };
    parser = { registerOscHandler: vi.fn(() => true) };
    loadAddon = vi.fn();
    onSelectionChange = vi.fn();
    attachCustomKeyEventHandler = vi.fn();
    focus = vi.fn();
    writeln = vi.fn();
    write = vi.fn();
    clearSelection = vi.fn();
    dispose = vi.fn();

    constructor(_options: unknown) {
      MockTerminal.instances.push(this);
    }

    open(container: HTMLElement): void {
      const xterm = document.createElement("div");
      xterm.className = "xterm";
      const viewport = document.createElement("div");
      viewport.className = "xterm-viewport";
      xterm.appendChild(viewport);
      container.appendChild(xterm);
    }

    onData(_handler: (data: string) => void): void {}

    getSelection(): string {
      return "";
    }

    hasSelection(): boolean {
      return false;
    }
  }

  class MockWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    static instances: MockWebSocket[] = [];

    readonly url: string;
    readyState = MockWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent<string>) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;

    constructor(url: string | URL) {
      this.url = String(url);
      MockWebSocket.instances.push(this);
    }

    send(data: string): void {
      this.sent.push(data);
    }

    close(): void {
      this.readyState = MockWebSocket.CLOSED;
    }
  }

  return { MockFitAddon, MockTerminal, MockWebSocket };
});

vi.mock("@xterm/xterm", () => ({ Terminal: MockTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: MockFitAddon }));
vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}));

// The dashboard polls every project at once; most tests only need one, so
// `fetchWorktrees` stands in for that project's slice of the hub listing.
const { fetchWorktrees, fetchPendingCreations, otherProjects } = vi.hoisted(() => ({
  fetchWorktrees: vi.fn<() => Promise<WorktreeInfo[]>>(),
  fetchPendingCreations: vi.fn<() => Promise<PendingCreationInfo[]>>(async () => []),
  otherProjects: { list: [] as ProjectWorktreeList[] },
}));

vi.mock("./lib/api", () => {
  const client = {
    closeWorktree: vi.fn(),
    createWorktree: vi.fn(),
    fetchAvailableBranches: vi.fn(),
    fetchBaseBranches: vi.fn(),
    fetchCiLogs: vi.fn(),
    fetchConfig: vi.fn(),
    fetchWorktreeDiff: vi.fn(),
    fetchLinearIssues: vi.fn(),
    openWorktree: vi.fn(),
    pullMain: vi.fn(),
    removeWorktree: vi.fn(),
    setWorktreeArchived: vi.fn(),
    sendWorktreePrompt: vi.fn(),
    updateDefaultAgent: vi.fn(),
  };
  return {
    projectApi: vi.fn(() => client),
    dismissNotification: vi.fn(),
    fetchJiraIssues: vi.fn(),
    fetchWorktreeArtifacts: vi.fn(async () => []),
    fetchWorktreeArtifactContent: vi.fn(),
    fetchAllProjectWorktrees: vi.fn(async (): Promise<ProjectWorktreeList[]> => [
      {
        prefix: "webmux",
        name: "webmux",
        worktrees: await fetchWorktrees(),
        pendingCreations: await fetchPendingCreations(),
        error: null,
      },
      ...otherProjects.list,
    ]),
    refreshWorktreeAgentTerminal: vi.fn(),
    setWorktreeLabel: vi.fn(),
    setWorktreeProfile: vi.fn(),
    subscribeNotifications: vi.fn(),
    terminalSocketUrl: vi.fn(() => "ws://localhost/ws"),
    uploadFiles: vi.fn(),
    fetchProjects: vi.fn(async () => []),
    addProject: vi.fn(),
    removeProject: vi.fn(),
  };
});

import App from "./App.svelte";
import {
  addProject,
  dismissNotification,
  fetchAllProjectWorktrees,
  fetchJiraIssues,
  fetchProjects,
  fetchWorktreeArtifactContent,
  fetchWorktreeArtifacts,
  projectApi,
  refreshWorktreeAgentTerminal,
  removeProject,
  setWorktreeLabel,
  setWorktreeProfile,
  subscribeNotifications,
  terminalSocketUrl,
} from "./lib/api";
import { DEFAULT_CONFIG_CREATED_TOAST } from "./lib/utils";
import { createJiraIssue } from "./test-fixtures/jira";
import { WorktreeSelection } from "./lib/worktree-selection.svelte";

const PROJECT = "webmux";
const api = projectApi(PROJECT);

function renderApp(project = PROJECT, initialToast: ToastInput | null = null): { onNoProjects: Mock<() => void> } {
  const onNoProjects = vi.fn<() => void>();
  render(App, { props: { selection: new WorktreeSelection(project), initialToast, onNoProjects } });
  return { onNoProjects };
}

/** Project whose client served a call of `method` (the first or the latest):
 *  every client call is `projectApi(project).method(...)`, so it's the
 *  `projectApi` call just before. */
function projectOfCall<T extends (...args: never[]) => unknown>(
  method: T,
  which: "first" | "last",
): string | undefined {
  const orders = vi.mocked(method).mock.invocationCallOrder;
  const order = (which === "first" ? orders[0] : orders.at(-1)) ?? 0;
  const { calls, invocationCallOrder } = vi.mocked(projectApi).mock;
  const index = invocationCallOrder.findLastIndex((callOrder) => callOrder < order);
  return calls[index]?.[0];
}

function projectOfFirstCall<T extends (...args: never[]) => unknown>(method: T): string | undefined {
  return projectOfCall(method, "first");
}

function projectOfLastCall<T extends (...args: never[]) => unknown>(method: T): string | undefined {
  return projectOfCall(method, "last");
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

class MockNotification {
  static permission: NotificationPermission = "denied";

  static requestPermission = vi.fn(async () => "denied" as const);

  constructor(_title: string, _options?: NotificationOptions) {}
}

const originalMatchMedia = window.matchMedia;
const originalNotification = globalThis.Notification;
const originalDialogShowModal = HTMLDialogElement.prototype.showModal;
const originalDialogClose = HTMLDialogElement.prototype.close;
const originalWebSocket = globalThis.WebSocket;
const originalResizeObserver = globalThis.ResizeObserver;
const originalRequestAnimationFrame = globalThis.requestAnimationFrame;

class MockResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    name: "repo",
    startupEnvs: {},
    profiles: [{ name: "default" }],
    agents: [
      {
        id: "claude",
        label: "Claude",
        kind: "builtin",
        capabilities: {
          terminal: true,
          inAppChat: true,
          conversationHistory: true,
          interrupt: true,
          resume: true,
        },
      },
      {
        id: "codex",
        label: "Codex",
        kind: "builtin",
        capabilities: {
          terminal: true,
          inAppChat: true,
          conversationHistory: true,
          interrupt: true,
          resume: true,
        },
      },
    ],
    defaultProfileName: "default",
    defaultAgentId: "claude",
    localDefaultAgentId: null,
    autoName: false,
    linkedRepos: [],
    linearAutoCreateWorktrees: false,
    autoRemoveOnMerge: false,
    projectDir: "/repo",
    mainBranch: "main",
    ide: "cursor",
    ...overrides,
  };
}

/** A create response for the given branches; ids follow `createWorktree`'s `wt-<branch>`. */
function createdResult(...branches: string[]): CreateWorktreeResponse {
  return { worktrees: branches.map((branch) => ({ branch, worktreeId: `wt-${branch}`, tmux: tmuxTarget(branch) })) };
}

function tmuxTarget(branch: string): TmuxTarget {
  return { session: "wm-webmux", windowTarget: `wm-webmux:=wm-${branch}` };
}

function createWorktree(branch: string, overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    project: PROJECT,
    id: `wt-${branch}`,
    managed: true,
    branch,
    label: null,
    archived: false,
    agent: "waiting",
    mux: "",
    path: `/repo/__worktrees/${branch}`,
    dir: `/repo/__worktrees/${branch}`,
    dirty: false,
    unpushed: false,
    status: "idle",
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

function createLinearIssuesResponse(overrides: Partial<LinearIssuesResponse> = {}): LinearIssuesResponse {
  return {
    availability: "ready",
    issues: [],
    ...overrides,
  };
}

function createAppNotification(overrides: Partial<AppNotification> = {}): AppNotification {
  return {
    id: 1,
    project: "webmux",
    worktreeId: "wt-feature/toast",
    branch: "feature/toast",
    type: "runtime_error",
    message: "Notification text",
    url: "https://example.com/notifications/1",
    timestamp: Date.UTC(2026, 3, 9, 11, 30, 0),
    ...overrides,
  };
}

function setupBrowserMocks(): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  Object.defineProperty(globalThis, "Notification", {
    configurable: true,
    writable: true,
    value: MockNotification,
  });
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: MockWebSocket,
  });
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    writable: true,
    value: MockResizeObserver,
  });
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    writable: true,
    value: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
  });
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement): void {
    this.open = true;
  });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement): void {
    this.open = false;
  });
}

function restoreBrowserMocks(): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
  Object.defineProperty(globalThis, "Notification", {
    configurable: true,
    writable: true,
    value: originalNotification,
  });
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: originalWebSocket,
  });
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    writable: true,
    value: originalResizeObserver,
  });
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    writable: true,
    value: originalRequestAnimationFrame,
  });
  HTMLDialogElement.prototype.showModal = originalDialogShowModal;
  HTMLDialogElement.prototype.close = originalDialogClose;
}

async function openCreateDialog(): Promise<void> {
  await fireEvent.click(await screen.findByTitle("New worktree (Cmd+K)"));
  await screen.findByText("New Worktree");
}

/** Open the menu of one of the create dialog's settings. */
async function openCreateSetting(name: "Agent" | "Base branch" | "Branch" | "Environment"): Promise<void> {
  await fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}\\b`) }));
}

async function typeBranchName(branch: string): Promise<HTMLElement> {
  await openCreateSetting("Branch");
  const field = screen.getByLabelText("Branch name");
  await fireEvent.input(field, { target: { value: branch } });
  return field;
}

async function nameBranch(branch: string): Promise<void> {
  await fireEvent.keyDown(await typeBranchName(branch), { key: "Enter" });
}

async function submitCreateDialog(): Promise<void> {
  await fireEvent.click(screen.getByRole("button", { name: /^Create (worktree|\d+ worktrees)$/ }));
}

async function openCreateDialogAndSubmit(branch: string): Promise<void> {
  await openCreateDialog();
  await nameBranch(branch);
  await submitCreateDialog();
}

async function openCreateDialogWithBaseAndSubmit(
  branch: string,
  baseBranch: string,
  defaultAgent?: string,
): Promise<void> {
  await openCreateDialog();
  if (defaultAgent) expect(screen.getByRole("button", { name: `Agent: ${defaultAgent}` })).toBeInTheDocument();
  await nameBranch(branch);
  await openCreateSetting("Base branch");
  await fireEvent.click(await screen.findByRole("button", { name: baseBranch }));
  await submitCreateDialog();
}

function sidebarProjectNames(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-project-header]")).map(
    (header) => header.dataset.projectHeader ?? "",
  );
}

/** A project's header button (named by it, then its badges). */
async function projectHeader(name: string): Promise<HTMLElement> {
  return within(await screen.findByRole("region", { name })).getByRole("button", {
    name: (accessibleName) => accessibleName.split(" · ")[0] === name,
  });
}

/** Make a project current through the hash, which reselects its last worktree. */
async function chooseProject(name: string): Promise<void> {
  await screen.findByRole("region", { name });
  window.history.replaceState(null, "", `#${name}`);
  await fireEvent(window, new HashChangeEvent("hashchange"));
}

function rowButton(branch: string): HTMLElement {
  return screen.getByRole("button", { name: new RegExp(`^${branch}\\b`, "i") });
}

function queryRowButton(branch: string): HTMLElement | null {
  return screen.queryByRole("button", { name: new RegExp(`^${branch}\\b`, "i") });
}

/** Right-click a row. */
async function openRowMenu(branch: string): Promise<HTMLElement> {
  await fireEvent.contextMenu(await screen.findByRole("button", { name: new RegExp(`^${branch}\\b`, "i") }));
  return screen.getByRole("menu");
}

describe("App create selection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    otherProjects.list = [];
    vi.mocked(fetchProjects).mockResolvedValue([]);
    MockTerminal.instances = [];
    MockFitAddon.instances = [];
    MockWebSocket.instances = [];
    cleanup();
    localStorage.clear();
    setupBrowserMocks();

    vi.mocked(projectApi).mockImplementation(() => api);
    vi.mocked(api.fetchConfig).mockResolvedValue(createConfig());
    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.fetchAvailableBranches).mockResolvedValue({ branches: [] });
    vi.mocked(api.fetchBaseBranches).mockResolvedValue({ branches: [] });
    vi.mocked(api.fetchLinearIssues).mockResolvedValue(createLinearIssuesResponse());
    vi.mocked(fetchJiraIssues).mockResolvedValue({ availability: "disabled", issues: [] });
    vi.mocked(api.fetchWorktreeDiff).mockResolvedValue({
      branchDiff: null,
      uncommitted: "",
      uncommittedTruncated: false,
      gitStatus: "",
      unpushedCommits: [],
    });
    vi.mocked(subscribeNotifications).mockReturnValue(() => {});
    vi.mocked(api.openWorktree).mockResolvedValue({ ok: true, tmux: tmuxTarget("feature/x") });
    vi.mocked(api.closeWorktree).mockResolvedValue({ ok: true });
    vi.mocked(api.removeWorktree).mockResolvedValue({ ok: true, branchDeleted: true });
    vi.mocked(api.setWorktreeArchived).mockResolvedValue({ ok: true, archived: true });
    vi.mocked(api.pullMain).mockResolvedValue({ status: "updated" });
    vi.mocked(dismissNotification).mockResolvedValue(undefined);
    vi.mocked(api.fetchCiLogs).mockResolvedValue({ logs: "" });
    vi.mocked(api.sendWorktreePrompt).mockResolvedValue({ ok: true, delivery: "typed" });
    vi.mocked(refreshWorktreeAgentTerminal).mockResolvedValue(undefined);
    vi.mocked(setWorktreeLabel).mockResolvedValue(null);
    vi.mocked(setWorktreeProfile).mockResolvedValue({ profile: "full", restarted: true });
  });

  afterEach(() => {
    cleanup();
    restoreBrowserMocks();
    window.history.replaceState(null, "", "/");
  });

  it("mirrors the selected worktree into the hash and the project's storage key", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("main"), createWorktree("feature/x")]);

    renderApp();

    await screen.findByTitle("main");
    await waitFor(() => expect(window.location.hash).toBe(`#${PROJECT}/main`));

    await fireEvent.click(screen.getByRole("button", { name: /^feature\/x\b/i }));

    await screen.findByTitle("feature/x");
    expect(window.location.hash).toBe(`#${PROJECT}/feature/x`);
    expect(localStorage.getItem(`wt-last-selected-worktree:${PROJECT}`)).toBe("wt-feature/x");
  });

  describe("side panel", () => {
    const plan: WorktreeArtifact = {
      id: "a1",
      path: "/repo/plan.txt",
      title: "Plan",
      kind: "text",
      url: `http://localhost/?artifact=a1#${PROJECT}/main`,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      exists: true,
      mtimeMs: 1,
      size: 1,
    };

    beforeEach(() => {
      vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("main"), createWorktree("feature/x")]);
      vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([plan]);
      vi.mocked(fetchWorktreeArtifactContent).mockResolvedValue({ content: "the plan", mtimeMs: 1 });
    });

    afterEach(() => {
      vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([]);
    });

    it("shows the diff or an artifact, one at a time, for the selected worktree", async () => {
      renderApp();
      await screen.findByTitle("main");
      const diffButton = screen.getByTitle("Review the changes of this branch");
      await fireEvent.click(diffButton);
      expect(await screen.findByRole("complementary", { name: "Changes" })).toBeInTheDocument();
      expect(document.querySelector("dialog")).toBeNull();
      await fireEvent.click(diffButton);
      expect(screen.queryByRole("complementary", { name: "Changes" })).toBeNull();

      await fireEvent.click(diffButton);
      await screen.findByRole("complementary", { name: "Changes" });
      await fireEvent.click(screen.getByTitle("Artifacts"));
      await fireEvent.click(await screen.findByText("Plan"));
      expect(await screen.findByRole("complementary", { name: "Artifact" })).toBeInTheDocument();
      expect(screen.queryByRole("complementary", { name: "Changes" })).toBeNull();

      await fireEvent.click(rowButton("feature/x"));
      await waitFor(() => expect(screen.queryByRole("complementary", { name: "Artifact" })).toBeNull());
    });

    it("toggles the CI checks of a PR and keeps them current", async () => {
      const withCheck = (status: "pending" | "success"): WorktreeInfo =>
        createWorktree("main", {
          prs: [
            {
              repo: "",
              number: 7,
              state: "open",
              isDraft: false,
              reviewDecision: "none",
              url: "https://github.com/org/repo/pull/7",
              updatedAt: "2026-01-01T00:00:00Z",
              ciStatus: status,
              ciChecks: [{ name: "types", status, url: null, jobId: 2 }],
              comments: [],
            },
          ],
        });
      vi.mocked(fetchWorktrees).mockResolvedValue([withCheck("pending")]);
      renderApp();
      const ciButton = await screen.findByRole("button", { name: "View CI checks for PR #7" });
      await fireEvent.click(ciButton);
      const panel = await screen.findByRole("complementary", { name: "CI checks" });
      expect(within(panel).getByRole("img", { name: "running" })).toBeInTheDocument();

      vi.mocked(fetchWorktrees).mockResolvedValue([withCheck("success")]);
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => expect(panel).toHaveTextContent("1 passed"), { timeout: 7000 });

      await fireEvent.click(ciButton);
      expect(screen.queryByRole("complementary", { name: "CI checks" })).toBeNull();
    }, 10_000);

    it("opens in a full-screen dialog on mobile", async () => {
      vi.mocked(window.matchMedia).mockImplementation(
        (query) => Object.assign(new EventTarget(), { matches: true, media: query }) as unknown as MediaQueryList,
      );
      renderApp();
      await fireEvent.click(await screen.findByTitle("Review the changes of this branch"));
      await waitFor(() => expect(document.querySelector("dialog")?.open).toBe(true));
      await waitFor(() => expect(document.querySelector("dialog")).toHaveTextContent("No changes"));
    });
  });

  it("selects the hash branch over the saved selection at mount", async () => {
    localStorage.setItem(`wt-last-selected-worktree:${PROJECT}`, "wt-feature/saved");
    window.history.replaceState(null, "", `/#${PROJECT}/feature/hash`);
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("feature/saved"), createWorktree("feature/hash")]);

    renderApp();

    expect(await screen.findByTitle("feature/hash")).toBeInTheDocument();
    expect(window.location.hash).toBe(`#${PROJECT}/feature/hash`);
  });

  it("ignores a hash that targets another project", async () => {
    localStorage.setItem(`wt-last-selected-worktree:${PROJECT}`, "wt-feature/saved");
    window.history.replaceState(null, "", "/#other/feature/hash");
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("feature/hash"), createWorktree("feature/saved")]);

    renderApp();

    expect(await screen.findByTitle("feature/saved")).toBeInTheDocument();
    expect(window.location.hash).toBe(`#${PROJECT}/feature/saved`);
  });

  it("selects the worktree a changed hash names, and puts back a hash naming an unknown one", async () => {
    otherProjects.list = [
      {
        prefix: "images",
        name: "images",
        worktrees: [createWorktree("feature/img", { project: "images" })],
        pendingCreations: [],
        error: null,
      },
    ];
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("main")]);
    const changeHash = (hash: string): void => {
      window.history.replaceState(null, "", `/${hash}`);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    };

    renderApp();
    await screen.findByTitle("main");

    changeHash("#images/feature/img");
    expect(await screen.findByTitle("feature/img")).toBeInTheDocument();
    expect(window.location.hash).toBe("#images/feature/img");

    changeHash(`#${PROJECT}/missing`);
    expect(window.location.hash).toBe("#images/feature/img");
    expect(screen.getByTitle("feature/img")).toBeInTheDocument();
  });

  it("does not restore a selection saved for another project", async () => {
    localStorage.setItem("wt-last-selected-worktree:other", "wt-feature/b");
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("feature/a"), createWorktree("feature/b")]);

    renderApp();

    expect(await screen.findByTitle("feature/a")).toBeInTheDocument();
  });

  it("refetches the config when moving back to a project, keeping the cached one meanwhile", async () => {
    otherProjects.list = [
      {
        prefix: "images",
        name: "images",
        worktrees: [createWorktree("feature/img", { project: "images" })],
        pendingCreations: [],
        error: null,
      },
    ];
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("feature/web")]);
    localStorage.setItem(`wt-last-selected-worktree:${PROJECT}`, "wt-feature/web");
    const edited = deferred<AppConfig>();
    vi.mocked(api.fetchConfig)
      .mockResolvedValueOnce(createConfig({ name: "repo" }))
      .mockResolvedValueOnce(createConfig({ name: "images" }))
      .mockReturnValueOnce(edited.promise);

    renderApp();
    await waitFor(() => expect(document.title).toBe("repo - Dashboard"));
    await chooseProject("images");
    await waitFor(() => expect(document.title).toBe("images - Dashboard"));
    await chooseProject(PROJECT);

    expect(document.title).toBe("repo - Dashboard");
    expect(api.fetchConfig).toHaveBeenCalledTimes(3);
    edited.resolve(createConfig({ name: "repo edited" }));
    await waitFor(() => expect(document.title).toBe("repo edited - Dashboard"));
  });

  it("retries a failed config load on a later poll", async () => {
    vi.mocked(api.fetchConfig).mockRejectedValueOnce(new Error("offline"));
    const startedAt = Date.now();
    const now = vi.spyOn(Date, "now");

    renderApp();
    await waitFor(() => expect(api.fetchConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fetchAllProjectWorktrees).toHaveBeenCalled());
    expect(document.title).toBe("Dev Dashboard");

    now.mockReturnValue(startedAt + 120_000);
    document.dispatchEvent(new Event("visibilitychange"));

    await waitFor(() => expect(document.title).toBe("repo - Dashboard"));
    now.mockRestore();
  });

  it("selects a worktree of another project from its notification toast", async () => {
    let onNotification: ((notification: AppNotification) => void) | undefined;
    otherProjects.list = [
      {
        prefix: "images",
        name: "images",
        worktrees: [
          createWorktree("main", { project: "images" }),
          createWorktree("feature/img", { project: "images" }),
        ],
        pendingCreations: [],
        error: null,
      },
    ];
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("main"), createWorktree("feature/img")]);
    vi.mocked(subscribeNotifications).mockImplementation((handleNotification) => {
      onNotification = handleNotification;
      return () => {};
    });

    renderApp();
    await screen.findByTitle("main");
    onNotification?.(
      createAppNotification({
        id: 1,
        project: "images",
        worktreeId: "wt-feature/img",
        branch: "feature/img",
        message: "Images done",
      }),
    );
    onNotification?.(
      createAppNotification({ id: 1, project: PROJECT, worktreeId: "wt-main", branch: "main", message: "Webmux done" }),
    );

    expect(await screen.findByText("Images done")).toBeInTheDocument();
    expect(screen.getByText("Webmux done")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Images done" }));

    expect(await screen.findByTitle("feature/img")).toBeInTheDocument();
    expect(window.location.hash).toBe("#images/feature/img");
    expect(screen.queryByText("Images done")).not.toBeInTheDocument();
    expect(screen.getByText("Webmux done")).toBeInTheDocument();
    expect(dismissNotification).toHaveBeenCalledWith(expect.objectContaining({ project: "images", id: 1 }));
  });

  it("moves the selection when the selected worktree disappears from the poll", async () => {
    vi.mocked(fetchWorktrees)
      .mockResolvedValueOnce([createWorktree("main"), createWorktree("feature/gone")])
      .mockResolvedValue([createWorktree("main")]);
    localStorage.setItem(`wt-last-selected-worktree:${PROJECT}`, "wt-feature/gone");

    renderApp();
    await screen.findByTitle("feature/gone");
    await fireEvent.click(screen.getByRole("button", { name: "Open Session" }));

    expect(await screen.findByTitle("main")).toBeInTheDocument();
    expect(localStorage.getItem(`wt-last-selected-worktree:${PROJECT}`)).toBe("wt-main");
  });

  it("stays on a worktree whose branch is renamed, keeping its favorite and moving the hash to the new branch", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([
      createWorktree("main"),
      createWorktree("change-me", { id: "wt-renamed", mux: "✓" }),
    ]);
    window.history.replaceState(null, "", `/#${PROJECT}/change-me`);

    renderApp();
    expect(await screen.findByTitle("change-me")).toBeInTheDocument();
    await fireEvent.click(within(await openRowMenu("change-me")).getByRole("menuitem", { name: "Add to favorites" }));

    vi.mocked(fetchWorktrees).mockResolvedValue([
      createWorktree("main"),
      createWorktree("feat/named", { id: "wt-renamed", mux: "✓" }),
    ]);
    document.dispatchEvent(new Event("visibilitychange"));

    await waitFor(() => expect(window.location.hash).toBe(`#${PROJECT}/feat/named`));
    expect(screen.getByTitle("feat/named")).toBeInTheDocument();
    expect(rowButton("feat/named")).toHaveAttribute("aria-current", "true");
    expect(rowButton("feat/named").textContent).toContain("★");
    // The terminal is addressed by id, so the rename neither remounts it nor points it elsewhere.
    expect(vi.mocked(terminalSocketUrl).mock.calls.filter(([, id]) => id === "wt-renamed")).toHaveLength(1);
    expect(localStorage.getItem(`wt-last-selected-worktree:${PROJECT}`)).toBe("wt-renamed");
    expect(JSON.parse(localStorage.getItem("wt-favorite-worktree-keys") ?? "[]")).toEqual([`${PROJECT}:wt-renamed`]);
  });

  it("marks and selects the worktree a notification names by its id, even after a branch rename", async () => {
    let onNotification: ((notification: AppNotification) => void) | undefined;
    vi.mocked(fetchWorktrees).mockResolvedValue([
      createWorktree("main"),
      createWorktree("feature/done", { id: "wt-done" }),
      createWorktree("feature/decoy", { id: "wt-decoy" }),
    ]);
    vi.mocked(subscribeNotifications).mockImplementation((handleNotification) => {
      onNotification = handleNotification;
      return () => {};
    });

    renderApp();
    await screen.findByTitle("main");
    // Emitted while the worktree was still on its old branch, now taken by another worktree.
    onNotification?.(
      createAppNotification({ id: 7, worktreeId: "wt-done", branch: "feature/decoy", message: "Done here" }),
    );
    await fireEvent.click(await screen.findByRole("button", { name: "Done here" }));

    expect(await screen.findByTitle("feature/done")).toBeInTheDocument();
    expect(rowButton("feature/done")).toHaveAttribute("aria-current", "true");
  });

  it("reports the current project with every poll", async () => {
    otherProjects.list = [
      {
        prefix: "images",
        name: "images",
        worktrees: [createWorktree("feature/img", { project: "images" })],
        pendingCreations: [],
        error: null,
      },
    ];

    renderApp();
    await waitFor(() => expect(fetchAllProjectWorktrees).toHaveBeenCalledWith(PROJECT));

    await chooseProject("images");
    expect(await screen.findByTitle("feature/img")).toBeInTheDocument();
    vi.mocked(fetchAllProjectWorktrees).mockClear();
    document.dispatchEvent(new Event("visibilitychange"));

    await waitFor(() => expect(fetchAllProjectWorktrees).toHaveBeenCalledWith("images"));
  });

  it("shows a project's fetch error in the sidebar and retries from it", async () => {
    vi.mocked(fetchAllProjectWorktrees).mockResolvedValueOnce([
      { prefix: PROJECT, name: PROJECT, worktrees: [], pendingCreations: [], error: "git exploded" },
    ]);

    renderApp();

    expect(await screen.findByText("Couldn't load worktrees")).toBeInTheDocument();
    expect(screen.getByText("git exploded")).toBeInTheDocument();
    expect((await projectHeader(PROJECT)).querySelector('[data-project-badge="error"]')).not.toBeNull();
    vi.mocked(fetchAllProjectWorktrees).mockClear();

    await fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(fetchAllProjectWorktrees).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText("Couldn't load worktrees")).not.toBeInTheDocument());
  });

  it("keeps the saved selection when the project's first poll fails", async () => {
    localStorage.setItem(`wt-last-selected-worktree:${PROJECT}`, "wt-feature/saved");
    vi.mocked(fetchAllProjectWorktrees).mockResolvedValueOnce([
      { prefix: PROJECT, name: PROJECT, worktrees: [], pendingCreations: [], error: "git exploded" },
    ]);
    const selection = new WorktreeSelection(PROJECT);

    render(App, { props: { selection, onNoProjects: vi.fn() } });

    expect(await screen.findByText("git exploded")).toBeInTheDocument();
    expect(selection.pending).toEqual({ project: PROJECT, id: "wt-feature/saved" });
    expect(window.location.hash).toBe(`#${PROJECT}`);
    expect(localStorage.getItem(`wt-last-selected-worktree:${PROJECT}`)).toBe("wt-feature/saved");
  });

  it("keeps a hash worktree pending, even through a hashchange, while its project fails to load, and selects it once loaded", async () => {
    window.history.replaceState(null, "", `/#${PROJECT}/feature/hash`);
    vi.mocked(fetchWorktrees).mockResolvedValue([
      createWorktree("main"),
      createWorktree("feature/hash", { id: "wt-hashed" }),
    ]);
    vi.mocked(fetchAllProjectWorktrees).mockResolvedValueOnce([
      { prefix: PROJECT, name: PROJECT, worktrees: [], pendingCreations: [], error: "git exploded" },
    ]);
    const selection = new WorktreeSelection(PROJECT);

    render(App, { props: { selection, onNoProjects: vi.fn() } });

    expect(await screen.findByText("git exploded")).toBeInTheDocument();
    expect(selection.pending).toEqual({ project: PROJECT, branch: "feature/hash" });
    expect(window.location.hash).toBe(`#${PROJECT}/feature/hash`);

    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(window.location.hash).toBe(`#${PROJECT}/feature/hash`);

    await fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(selection.selected).toEqual({ project: PROJECT, id: "wt-hashed" }));
    expect(window.location.hash).toBe(`#${PROJECT}/feature/hash`);
  });

  it("selects by id the worktree a changed hash names by branch", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("main"), createWorktree("feature/x", { id: "wt-x" })]);
    const selection = new WorktreeSelection(PROJECT);

    render(App, { props: { selection, onNoProjects: vi.fn() } });
    await screen.findByTitle("main");
    window.history.replaceState(null, "", `/#${PROJECT}/feature/x`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));

    expect(await screen.findByTitle("feature/x")).toBeInTheDocument();
    expect(selection.selected).toEqual({ project: PROJECT, id: "wt-x" });
    expect(localStorage.getItem(`wt-last-selected-worktree:${PROJECT}`)).toBe("wt-x");
  });

  it("drops the pending auto-select of a create once the user selects another project's worktree", async () => {
    otherProjects.list = [
      {
        prefix: "images",
        name: "images",
        worktrees: [createWorktree("feature/img", { project: "images" })],
        pendingCreations: [],
        error: null,
      },
    ];
    vi.mocked(fetchProjects).mockResolvedValue([
      { prefix: PROJECT, name: PROJECT, path: "/repos/webmux", active: true },
      { prefix: "images", name: "images", path: "/repos/images", active: false },
    ]);
    const creatingWorktree = createWorktree("feature/new", { creating: true, creationPhase: "creating_worktree" });
    const createResult = deferred<CreateWorktreeResponse>();
    vi.mocked(fetchWorktrees)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([creatingWorktree])
      .mockResolvedValue([createWorktree("feature/new")]);
    vi.mocked(api.createWorktree).mockReturnValueOnce(createResult.promise);

    renderApp();
    await screen.findByText("Select a worktree");
    await openCreateDialogAndSubmit("feature/new");
    await waitFor(() => expect(fetchWorktrees).toHaveBeenCalledTimes(2));

    await chooseProject("images");
    expect(await screen.findByTitle("feature/img")).toBeInTheDocument();

    createResult.resolve(createdResult("feature/new"));
    await waitFor(() => expect(fetchWorktrees).toHaveBeenCalledTimes(3));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(screen.getByTitle("feature/img")).toBeInTheDocument();
    expect(window.location.hash).toBe("#images/feature/img");
  });

  it("drops the pending auto-select of a create once the hash moves to another project", async () => {
    otherProjects.list = [
      {
        prefix: "images",
        name: "images",
        worktrees: [createWorktree("feature/img", { project: "images" })],
        pendingCreations: [],
        error: null,
      },
    ];
    const creatingWorktree = createWorktree("feature/new", { creating: true, creationPhase: "creating_worktree" });
    const createResult = deferred<CreateWorktreeResponse>();
    vi.mocked(fetchWorktrees)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([creatingWorktree])
      .mockResolvedValue([createWorktree("feature/new")]);
    vi.mocked(api.createWorktree).mockReturnValueOnce(createResult.promise);

    renderApp();
    await screen.findByText("Select a worktree");
    await openCreateDialogAndSubmit("feature/new");
    await waitFor(() => expect(fetchWorktrees).toHaveBeenCalledTimes(2));

    window.history.replaceState(null, "", "/#images");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(await screen.findByTitle("feature/img")).toBeInTheDocument();

    createResult.resolve(createdResult("feature/new"));
    await waitFor(() => expect(fetchWorktrees).toHaveBeenCalledTimes(3));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(screen.getByTitle("feature/img")).toBeInTheDocument();
    expect(window.location.hash).toBe("#images/feature/img");
  });

  function useThreeProjects(): void {
    otherProjects.list = [
      {
        prefix: "images",
        name: "images",
        worktrees: [
          createWorktree("main", { project: "images" }),
          createWorktree("feature/img", { project: "images" }),
        ],
        pendingCreations: [],
        error: null,
      },
      {
        prefix: "docs",
        name: "docs",
        worktrees: [createWorktree("feature/doc", { project: "docs" })],
        pendingCreations: [],
        error: null,
      },
    ];
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("main"), createWorktree("feature/web")]);
  }

  it("lists every project's worktrees in one sidebar, whichever is selected", async () => {
    useThreeProjects();

    renderApp();
    await screen.findByTitle("main");
    expect(sidebarProjectNames()).toEqual(["webmux", "images", "docs"]);
    expect(rowButton("feature/web")).toBeInTheDocument();

    await fireEvent.click(rowButton("feature/img"));

    await waitFor(() => expect(window.location.hash).toBe("#images/feature/img"));
    expect(window.location.pathname).toBe("/");
    expect(sidebarProjectNames()).toEqual(["webmux", "images", "docs"]);
    expect(rowButton("feature/web")).toBeInTheDocument();
    expect(rowButton("feature/doc")).toBeInTheDocument();
  });

  it("collapses a project without changing the selection, and remembers it", async () => {
    useThreeProjects();
    renderApp();
    await screen.findByTitle("main");

    await fireEvent.click(await projectHeader(PROJECT));

    expect(queryRowButton("feature/web")).not.toBeInTheDocument();
    expect(window.location.hash).toBe(`#${PROJECT}/main`);
    expect(screen.getByTitle("main")).toBeInTheDocument();
    expect(await projectHeader(PROJECT)).toHaveAttribute("aria-current", "true");

    cleanup();
    renderApp();
    await screen.findByTitle("main");
    expect(await projectHeader(PROJECT)).toHaveAttribute("aria-expanded", "false");
    expect(rowButton("feature/img")).toBeInTheDocument();
  });

  it("opens a collapsed project when a link selects one of its worktrees", async () => {
    useThreeProjects();
    renderApp();
    await screen.findByTitle("main");
    await fireEvent.click(await projectHeader("images"));
    expect(queryRowButton("feature/img")).not.toBeInTheDocument();

    window.history.replaceState(null, "", "/#images/feature/img");
    window.dispatchEvent(new HashChangeEvent("hashchange"));

    await waitFor(() => expect(queryRowButton("feature/img")).toHaveAttribute("aria-current", "true"));
  });

  it("makes a project without worktrees current from its header, then collapses it", async () => {
    useThreeProjects();
    otherProjects.list[1] = { ...otherProjects.list[1]!, worktrees: [] };
    renderApp();
    await screen.findByTitle("main");

    await fireEvent.click(await projectHeader("docs"));
    await waitFor(() => expect(window.location.hash).toBe("#docs"));
    expect(await projectHeader("docs")).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByRole("button", { name: /^Linear \(0\) · docs\b/ })).toBeInTheDocument();

    await fireEvent.click(await projectHeader("docs"));
    expect(await projectHeader("docs")).toHaveAttribute("aria-expanded", "false");
    expect(window.location.hash).toBe("#docs");
  });

  it("reselects a project's last selected worktree when coming back to it", async () => {
    useThreeProjects();
    localStorage.setItem(`wt-last-selected-worktree:${PROJECT}`, "wt-feature/web");

    renderApp();
    await screen.findByTitle("feature/web");
    await chooseProject("images");
    await fireEvent.click(rowButton("feature/img"));
    await waitFor(() => expect(window.location.hash).toBe("#images/feature/img"));

    await chooseProject(PROJECT);
    await waitFor(() => expect(window.location.hash).toBe(`#${PROJECT}/feature/web`));
    await chooseProject("images");
    await waitFor(() => expect(window.location.hash).toBe("#images/feature/img"));
  });

  it("marks read the remembered worktree a project switch reselects", async () => {
    let onNotification: ((notification: AppNotification) => void) | undefined;
    vi.mocked(subscribeNotifications).mockImplementation((handleNotification) => {
      onNotification = handleNotification;
      return () => {};
    });
    useThreeProjects();
    otherProjects.list[0].worktrees = [
      createWorktree("main", { project: "images", agent: "idle" }),
      createWorktree("feature/img", { project: "images", agent: "done", mux: "✓" }),
    ];
    localStorage.setItem("wt-last-selected-worktree:images", "wt-feature/img");

    renderApp();
    await screen.findByTitle("main");
    onNotification?.(
      createAppNotification({ id: 1, project: "images", worktreeId: "wt-feature/img", branch: "feature/img" }),
    );
    expect(await screen.findByRole("button", { name: "images · 1 needs you" })).toBeInTheDocument();

    await chooseProject("images");

    await waitFor(() => expect(window.location.hash).toBe("#images/feature/img"));
    expect(rowButton("feature/img")).not.toHaveAttribute("title", expect.stringContaining("Finished, unread"));
    expect(screen.getByRole("button", { name: "images" })).toBeInTheDocument();
  });

  it("falls back to the first row when coming back to a project whose remembered worktree is gone", async () => {
    useThreeProjects();
    localStorage.setItem("wt-last-selected-worktree:images", "wt-feature/removed");

    renderApp();
    await screen.findByTitle("main");
    await chooseProject("images");

    await waitFor(() => expect(window.location.hash).toBe("#images/main"));
    expect(screen.getByTitle("main")).toBeInTheDocument();
    expect(localStorage.getItem("wt-last-selected-worktree:images")).toBe("wt-main");
  });

  it("shows an empty state with New worktree for a project without worktrees", async () => {
    useThreeProjects();
    otherProjects.list[1] = { ...otherProjects.list[1]!, worktrees: [] };

    renderApp();
    await screen.findByTitle("main");
    await chooseProject("docs");

    await waitFor(() => expect(window.location.hash).toBe("#docs"));
    expect(screen.getByText("No worktrees yet.")).toBeInTheDocument();
    expect(screen.getByText("No worktrees in docs yet")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "New worktree" })).toHaveLength(2);
  });

  it("shows no empty state for a project whose only worktree is still naming its branch", async () => {
    useThreeProjects();
    otherProjects.list[1] = {
      ...otherProjects.list[1]!,
      worktrees: [],
      pendingCreations: [
        {
          project: "docs",
          id: "wt-new",
          profile: "default",
          agentName: "claude",
          agentLabel: "Claude",
          phase: "naming_branch",
        },
      ],
    };

    renderApp();
    await screen.findByTitle("main");
    await chooseProject("docs");

    await waitFor(() => expect(window.location.hash).toBe("#docs"));
    expect(screen.getByRole("button", { name: "Naming branch…" })).toBeInTheDocument();
    expect(screen.queryByText("No worktrees in docs yet")).not.toBeInTheDocument();
  });

  it("badges project headers with what needs you and running agents", async () => {
    useThreeProjects();
    otherProjects.list[0] = {
      ...otherProjects.list[0]!,
      worktrees: [
        createWorktree("main", { project: "images", agent: "waiting", mux: "✓" }),
        createWorktree("feature/img", { project: "images", agent: "error", mux: "✓" }),
      ],
    };
    otherProjects.list[1] = {
      ...otherProjects.list[1]!,
      worktrees: [createWorktree("feature/doc", { project: "docs", agent: "working", mux: "✓" })],
    };

    renderApp();
    await screen.findByTitle("main");
    const images = screen.getByRole("button", { name: "images · 2 need you" });
    const docs = screen.getByRole("button", { name: "docs · agents running" });

    expect(images.querySelector('[data-project-badge="needs-you"]')).toHaveTextContent("2");
    expect(images).toHaveAttribute("title", "images · 2 need you");
    expect(docs.querySelector('[data-project-badge="running"]')).not.toBeNull();
    expect(docs.querySelector('[data-project-badge="needs-you"]')).toBeNull();
  });

  it("moves through every project's rows with Cmd/Ctrl+Shift+Up/Down, from a text field and the terminal too", async () => {
    useThreeProjects();
    localStorage.setItem(`wt-last-selected-worktree:${PROJECT}`, "wt-feature/web");

    renderApp();
    await screen.findByTitle("feature/web");
    const search = screen.getByLabelText("Search worktrees");
    const terminalInput = document.createElement("textarea");
    terminalInput.className = "xterm-helper-textarea";
    document.body.appendChild(terminalInput);
    async function press(
      target: Window | HTMLElement,
      key: string,
      hash: string,
      mod: KeyboardEventInit,
    ): Promise<void> {
      expect(await fireEvent.keyDown(target, { key, shiftKey: true, ...mod })).toBe(false);
      await waitFor(() => expect(window.location.hash).toBe(hash));
    }

    await press(window, "ArrowUp", `#${PROJECT}/main`, { metaKey: true });
    await press(window, "ArrowUp", `#${PROJECT}/main`, { metaKey: true });
    await press(search, "ArrowDown", `#${PROJECT}/feature/web`, { ctrlKey: true });
    await press(terminalInput, "ArrowDown", "#images/main", { ctrlKey: true });
    await press(window, "ArrowDown", "#images/feature/img", { metaKey: true });

    expect(await fireEvent.keyDown(window, { key: "ArrowUp", ctrlKey: true })).toBe(true);
    expect(window.location.hash).toBe("#images/feature/img");
    terminalInput.remove();
  });

  it("searches every project's worktrees, leaving out projects without a match", async () => {
    useThreeProjects();

    renderApp();
    await screen.findByTitle("main");
    await fireEvent.input(screen.getByLabelText("Search worktrees"), { target: { value: "doc" } });

    expect(sidebarProjectNames()).toEqual(["docs"]);
    expect(rowButton("feature/doc")).toBeInTheDocument();
    expect(screen.getByTitle("main")).toBeInTheDocument();
  });

  it("creates a sub-worktree in the parent row's project", async () => {
    useThreeProjects();
    vi.mocked(api.createWorktree).mockResolvedValue(createdResult("feature/doc-child"));

    renderApp();
    await screen.findByTitle("main");
    await chooseProject("docs");
    await fireEvent.click(
      within(await openRowMenu("feature/doc")).getByRole("menuitem", { name: "Create sub-worktree" }),
    );
    expect(await screen.findByText("New Sub-Worktree")).toBeInTheDocument();
    await nameBranch("feature/doc-child");
    await submitCreateDialog();

    await waitFor(() => expect(api.createWorktree).toHaveBeenCalled());
    expect(projectOfFirstCall(api.createWorktree)).toBe("docs");
  });

  it("opens the sub-worktree dialog only once the row's project config has loaded", async () => {
    useThreeProjects();
    const docsConfig = deferred<AppConfig>();
    vi.mocked(api.fetchConfig).mockImplementation(() =>
      vi.mocked(projectApi).mock.lastCall?.[0] === "docs" ? docsConfig.promise : Promise.resolve(createConfig()),
    );

    renderApp();
    await screen.findByTitle("main");
    await chooseProject("docs");
    await fireEvent.click(
      within(await openRowMenu("feature/doc")).getByRole("menuitem", { name: "Create sub-worktree" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText("New Sub-Worktree")).not.toBeInTheDocument();

    docsConfig.resolve(createConfig({ startupEnvs: { DOCS_ENV: "preview" } }));

    expect(await screen.findByText("New Sub-Worktree")).toBeInTheDocument();
    await openCreateSetting("Environment");
    expect(screen.getByLabelText("DOCS_ENV")).toHaveValue("preview");
    await fireEvent.click(screen.getByRole("checkbox", { name: /^Remember profile and environment/ }));
    await submitCreateDialog();
    expect(localStorage.getItem("wt-default-envs")).toBe('{"DOCS_ENV":"preview"}');
  });

  it("drops a pending sub-worktree dialog with a toast when its project config fails to load", async () => {
    useThreeProjects();
    vi.mocked(api.fetchConfig).mockImplementation(() =>
      vi.mocked(projectApi).mock.lastCall?.[0] === "docs"
        ? Promise.reject(new Error("offline"))
        : Promise.resolve(createConfig()),
    );

    renderApp();
    await screen.findByTitle("main");
    await chooseProject("docs");
    await fireEvent.click(
      within(await openRowMenu("feature/doc")).getByRole("menuitem", { name: "Create sub-worktree" }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Failed to load the docs config: offline");
    expect(screen.queryByText("New Sub-Worktree")).not.toBeInTheDocument();
  });

  it("opens, closes, archives and removes a row through its project's API, by worktree id", async () => {
    useThreeProjects();
    otherProjects.list[1] = {
      ...otherProjects.list[1]!,
      worktrees: [
        createWorktree("feature/doc", { project: "docs", mux: "✓", id: "doc-id" }),
        createWorktree("feature/closed", { project: "docs", id: "closed-id" }),
      ],
    };

    renderApp();
    await screen.findByTitle("main");
    await chooseProject("docs");
    async function runRowAction(label: string, branch = "feature/doc"): Promise<void> {
      await fireEvent.click(within(await openRowMenu(branch)).getByRole("menuitem", { name: label }));
    }

    await runRowAction("Open", "feature/closed");
    await waitFor(() => expect(api.openWorktree).toHaveBeenCalledWith({ params: { id: "closed-id" }, body: {} }));
    expect(projectOfFirstCall(api.openWorktree)).toBe("docs");

    await runRowAction("Close");
    await waitFor(() => expect(api.closeWorktree).toHaveBeenCalledWith({ params: { id: "doc-id" } }));
    expect(projectOfFirstCall(api.closeWorktree)).toBe("docs");

    await runRowAction("Archive");
    await waitFor(() =>
      expect(api.setWorktreeArchived).toHaveBeenCalledWith({ params: { id: "doc-id" }, body: { archived: true } }),
    );
    expect(projectOfFirstCall(api.setWorktreeArchived)).toBe("docs");

    await runRowAction("Remove");
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent('Remove worktree "feature/doc" from docs?');
    await fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(api.removeWorktree).toHaveBeenCalledWith({ params: { id: "doc-id" }, body: { force: true } }),
    );
    expect(projectOfFirstCall(api.removeWorktree)).toBe("docs");
  });

  it("selects the row above a removed worktree, within its project", async () => {
    useThreeProjects();

    renderApp();
    await screen.findByTitle("main");
    await chooseProject("images");
    await fireEvent.click(rowButton("feature/img"));
    await waitFor(() => expect(window.location.hash).toBe("#images/feature/img"));

    await fireEvent.click(within(await openRowMenu("feature/img")).getByRole("menuitem", { name: "Remove" }));
    await fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));

    await waitFor(() =>
      expect(api.removeWorktree).toHaveBeenCalledWith({ params: { id: "wt-feature/img" }, body: { force: true } }),
    );
    expect(projectOfFirstCall(api.removeWorktree)).toBe("images");
    await waitFor(() => expect(window.location.hash).toBe("#images/main"));
  });

  it("keeps the current selection when a new worktree is created from an existing selection", async () => {
    const existingWorktree = createWorktree("main");
    const creatingWorktree = createWorktree("feature/new", {
      creating: true,
      creationPhase: "creating_worktree",
    });
    const newWorktree = createWorktree("feature/new");
    const createResult = deferred<CreateWorktreeResponse>();

    vi.mocked(fetchWorktrees)
      .mockResolvedValueOnce([existingWorktree])
      .mockResolvedValueOnce([existingWorktree, creatingWorktree])
      .mockResolvedValueOnce([existingWorktree, newWorktree])
      .mockResolvedValue([existingWorktree, newWorktree]);
    vi.mocked(api.createWorktree).mockReturnValueOnce(createResult.promise);

    renderApp();

    await screen.findByTitle("main");

    await openCreateDialogAndSubmit("feature/new");

    await waitFor(() => {
      expect(fetchWorktrees).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByRole("button", { name: "Creating worktree…" })).toBeInTheDocument();
    expect(screen.getByTitle("main")).toBeInTheDocument();
    expect(screen.queryByTitle("feature/new")).not.toBeInTheDocument();

    createResult.resolve(createdResult("feature/new"));

    await waitFor(() => {
      expect(fetchWorktrees).toHaveBeenCalledTimes(3);
    });
    expect(screen.getByTitle("main")).toBeInTheDocument();
    expect(screen.queryByTitle("feature/new")).not.toBeInTheDocument();
  });

  it("selects the created worktree by the id it chose, while it is created and after", async () => {
    // Paired create: the primary's branch moved on by the time the list refreshes, and the
    // other agent's worktree sorts first, so only the id points at the primary.
    const createResult = deferred<CreateWorktreeResponse>();

    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.createWorktree).mockReturnValueOnce(createResult.promise);

    renderApp();

    await screen.findByText("Select a worktree");

    await openCreateDialogAndSubmit("feature/new");
    // The client chose the primary's id: it follows that row while the create runs.
    const primaryId = vi.mocked(api.createWorktree).mock.calls[0]?.[0]?.body?.worktreeId ?? "";
    expect(primaryId).not.toBe("");
    vi.mocked(fetchWorktrees).mockResolvedValue([
      createWorktree("aaa-second", { id: "wt-second", creating: true, creationPhase: "creating_worktree" }),
      createWorktree("zzz-renamed", { id: primaryId, creating: true, creationPhase: "creating_worktree" }),
    ]);
    document.dispatchEvent(new Event("visibilitychange"));

    await waitFor(() => {
      expect(window.location.hash).toBe(`#${PROJECT}/zzz-renamed`);
    });

    vi.mocked(fetchWorktrees).mockResolvedValue([
      createWorktree("aaa-second", { id: "wt-second" }),
      createWorktree("zzz-renamed", { id: primaryId }),
    ]);
    createResult.resolve({
      worktrees: [
        { branch: "claude-feature/new", worktreeId: primaryId, tmux: tmuxTarget("claude-feature/new") },
        { branch: "codex-feature/new", worktreeId: "wt-second", tmux: tmuxTarget("codex-feature/new") },
      ],
    });

    await waitFor(() => {
      expect(localStorage.getItem(`wt-last-selected-worktree:${PROJECT}`)).toBe(primaryId);
    });
    expect(window.location.hash).toBe(`#${PROJECT}/zzz-renamed`);
  });

  it("selects the new worktree when nothing was selected before creation", async () => {
    const creatingWorktree = createWorktree("feature/new", {
      creating: true,
      creationPhase: "creating_worktree",
    });
    const newWorktree = createWorktree("feature/new");
    const createResult = deferred<CreateWorktreeResponse>();

    vi.mocked(fetchWorktrees)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([creatingWorktree])
      .mockResolvedValueOnce([newWorktree])
      .mockResolvedValue([newWorktree]);
    vi.mocked(api.createWorktree).mockReturnValueOnce(createResult.promise);

    renderApp();

    await screen.findByText("Select a worktree");

    await openCreateDialogAndSubmit("feature/new");
    createResult.resolve(createdResult("feature/new"));

    await waitFor(() => {
      expect(fetchWorktrees).toHaveBeenCalledTimes(3);
    });
    expect(screen.getByTitle("feature/new")).toBeInTheDocument();
  });

  it("shows a row while the branch is named and selects the worktree it becomes, never the pending row", async () => {
    const pending: PendingCreationInfo = {
      project: "webmux",
      id: "wt-new",
      profile: "default",
      agentName: "claude",
      agentLabel: "Claude",
      phase: "naming_branch",
    };
    const creatingWorktree = createWorktree("fix-login", {
      id: "wt-new",
      creating: true,
      creationPhase: "creating_worktree",
    });
    const newWorktree = createWorktree("fix-login", { id: "wt-new" });
    const createResult = deferred<CreateWorktreeResponse>();

    vi.mocked(fetchWorktrees)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([creatingWorktree])
      .mockResolvedValue([newWorktree]);
    vi.mocked(fetchPendingCreations).mockResolvedValueOnce([]).mockResolvedValueOnce([pending]);
    vi.mocked(api.createWorktree).mockReturnValueOnce(createResult.promise);

    renderApp();

    await screen.findByText("Select a worktree");
    await openCreateDialog();
    await fireEvent.input(screen.getByLabelText(/Prompt/i), { target: { value: "Fix the login flow" } });
    await submitCreateDialog();

    const pendingRow = await screen.findByRole("button", { name: "Naming branch…" });
    expect(pendingRow).toBeDisabled();
    expect(screen.getByText("Select a worktree")).toBeInTheDocument();

    // The next 1s create poll reports the named worktree under the same id.
    await waitFor(() => expect(window.location.hash).toBe("#webmux/fix-login"), { timeout: 3000 });
    expect(screen.getByRole("button", { name: "Creating worktree…" })).toBe(pendingRow);

    createResult.resolve(createdResult("fix-login"));
    await waitFor(() => expect(screen.getByRole("button", { name: /^fix-login\b/ })).toBe(pendingRow));
  });

  it("shows an error toast when worktree creation fails", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.createWorktree).mockRejectedValueOnce(new Error("branch exists"));

    renderApp();

    await screen.findByText("Select a worktree");
    await openCreateDialogAndSubmit("feature/new");

    const toast = await screen.findByRole("alert");
    expect(toast).toHaveTextContent("Failed to create: branch exists");
  });

  it("dismisses notification toasts through the notification API", async () => {
    let onNotification: ((notification: AppNotification) => void) | undefined;

    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(subscribeNotifications).mockImplementation((handleNotification) => {
      onNotification = handleNotification;
      return () => {};
    });

    renderApp();

    await screen.findByText("Select a worktree");
    onNotification?.(createAppNotification({ id: 42, project: "images", message: "Background error" }));

    const toast = await screen.findByRole("alert");
    const dismissButton = Array.from(toast.querySelectorAll("button")).find(
      (button) => button.textContent === "\u00d7",
    );

    expect(dismissButton).toBeDefined();
    await fireEvent.click(dismissButton!);

    expect(dismissNotification).toHaveBeenCalledWith(expect.objectContaining({ project: "images", id: 42 }));
  });

  it("shows a success toast when pulling a linked repo succeeds", async () => {
    vi.mocked(api.fetchConfig).mockResolvedValue(
      createConfig({
        projectDir: "/repo",
        mainBranch: "main",
        linkedRepos: [{ alias: "shared", dir: "/repos/shared" }],
      }),
    );
    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.pullMain).mockResolvedValueOnce({ status: "updated" });

    renderApp();

    await screen.findByText("Select a worktree");
    await fireEvent.click(await screen.findByRole("button", { name: `Actions for ${PROJECT}` }));
    await fireEvent.click(await screen.findByRole("menuitem", { name: "Pull shared" }));
    await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Pull" }));

    expect(api.pullMain).toHaveBeenCalledWith({ body: { repo: "shared" } });
    expect(await screen.findByRole("alert")).toHaveTextContent('Pulled latest "shared" from remote');
  });

  describe("project actions", () => {
    function useImagesProject(
      worktrees: WorktreeInfo[] = [createWorktree("feature/img", { project: "images" })],
    ): void {
      otherProjects.list = [{ prefix: "images", name: "images", worktrees, pendingCreations: [], error: null }];
    }

    async function openProjectMenu(name: string): Promise<void> {
      await fireEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
    }

    async function submitCreate(branch: string): Promise<void> {
      await screen.findByText("New Worktree");
      await nameBranch(branch);
      await submitCreateDialog();
      await waitFor(() => expect(api.createWorktree).toHaveBeenCalled());
    }

    beforeEach(() => {
      vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("feature/web")]);
      vi.mocked(api.createWorktree).mockResolvedValue(createdResult("feature/new"));
    });

    it("creates a worktree in a project from its header's + button", async () => {
      useImagesProject();
      renderApp();
      await chooseProject("images");

      await fireEvent.click(await screen.findByRole("button", { name: "New worktree in images" }));
      await submitCreate("feature/plus");
      expect(projectOfLastCall(api.createWorktree)).toBe("images");
    });

    it("closes the project menu when a row is right-clicked", async () => {
      renderApp();

      await openProjectMenu(PROJECT);
      const menu = await openRowMenu("feature/web");

      expect(screen.queryByRole("menuitem", { name: "Remove project" })).not.toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: "Archive" })).toBeInTheDocument();
    });

    it("pulls the header's project and opens it in the IDE", async () => {
      useImagesProject();
      vi.mocked(api.fetchConfig).mockResolvedValue(
        createConfig({
          projectDir: "/repos/images",
          mainBranch: "trunk",
          linkedRepos: [{ alias: "shared", dir: "/repos/shared" }],
        }),
      );
      renderApp();
      await chooseProject("images");

      await openProjectMenu("images");
      expect(await screen.findByRole("menuitem", { name: "Open in Cursor" })).toHaveAttribute(
        "href",
        "cursor://file/repos/images",
      );
      expect(screen.getByRole("menuitem", { name: "Open shared in Cursor" })).toHaveAttribute(
        "href",
        "cursor://file/repos/shared",
      );
      expect(screen.queryByRole("menuitem", { name: "Pull trunk" })).not.toBeInTheDocument();
      await fireEvent.click(screen.getByRole("menuitem", { name: "Pull shared" }));
      await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Pull" }));

      await waitFor(() => expect(api.pullMain).toHaveBeenCalledWith({ body: { repo: "shared" } }));
      expect(projectOfLastCall(api.pullMain)).toBe("images");
    });

    it("creates with Cmd+K in the current project", async () => {
      useImagesProject();
      renderApp();

      await chooseProject("images");
      await fireEvent.keyDown(window, { key: "k", metaKey: true });
      await submitCreate("feature/cmdk");

      expect(projectOfLastCall(api.createWorktree)).toBe("images");
    });

    it("creates with Cmd+K in the current project when it has no worktree", async () => {
      useImagesProject([]);
      renderApp("images");

      await screen.findByText("No worktrees yet.");
      await fireEvent.keyDown(window, { key: "k", metaKey: true });
      await submitCreate("feature/cmdk");

      expect(projectOfLastCall(api.createWorktree)).toBe("images");
    });

    const imagesSummary = { prefix: "images", name: "images", path: "/repos/images", active: false };

    it("adds a project from the sidebar, which then lists it", async () => {
      vi.mocked(addProject).mockImplementation(async () => {
        useImagesProject();
        return { project: imagesSummary, createdConfig: false, configPath: "/repos/images/.webmux.yaml" };
      });
      renderApp();
      await screen.findByRole("region", { name: PROJECT });

      await fireEvent.click(screen.getByRole("button", { name: "Add project" }));
      await fireEvent.input(screen.getByLabelText("Path to a git repo"), { target: { value: "/repos/images" } });
      await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Add" }));

      expect(addProject).toHaveBeenCalledWith("/repos/images");
      await waitFor(() => expect(sidebarProjectNames()).toEqual([PROJECT, "images"]));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.queryByText(DEFAULT_CONFIG_CREATED_TOAST.message)).not.toBeInTheDocument();
    });

    it("toasts that a default config with yolo was written when the repo had none", async () => {
      vi.mocked(addProject).mockImplementation(async () => {
        useImagesProject();
        return { project: imagesSummary, createdConfig: true, configPath: "/repos/images/.webmux.yaml" };
      });
      renderApp();
      await screen.findByRole("region", { name: PROJECT });

      await fireEvent.click(screen.getByRole("button", { name: "Add project" }));
      await fireEvent.input(screen.getByLabelText("Path to a git repo"), { target: { value: "/repos/images" } });
      await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Add" }));

      const toast = await screen.findByRole("alert");
      expect(toast).toHaveTextContent("Created a default .webmux.yaml (agents run with yolo: true).");
      expect(toast).toHaveTextContent("Every option is documented inline — review it and commit it.");
    });

    it("shows the toast it was mounted with", async () => {
      renderApp(PROJECT, DEFAULT_CONFIG_CREATED_TOAST);

      expect(await screen.findByRole("alert")).toHaveTextContent(DEFAULT_CONFIG_CREATED_TOAST.message);
    });

    it("removes a project after confirming and moves the selection off it", async () => {
      useImagesProject();
      vi.mocked(removeProject).mockImplementation(async () => {
        otherProjects.list = [];
      });
      vi.mocked(fetchProjects).mockResolvedValue([{ prefix: PROJECT, name: PROJECT, path: "/repo", active: true }]);
      const { onNoProjects } = renderApp();
      await screen.findByTitle("feature/web");
      await chooseProject("images");
      expect(await screen.findByTitle("feature/img")).toBeInTheDocument();

      await openProjectMenu("images");
      await fireEvent.click(screen.getByRole("menuitem", { name: "Remove project" }));
      expect(removeProject).not.toHaveBeenCalled();
      await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));

      expect(removeProject).toHaveBeenCalledWith("images");
      await waitFor(() => expect(sidebarProjectNames()).toEqual([PROJECT]));
      expect(await screen.findByTitle("feature/web")).toBeInTheDocument();
      expect(window.location.hash).toBe(`#${PROJECT}/feature/web`);
      expect(onNoProjects).not.toHaveBeenCalled();
    });

    it("falls back to the empty state once the last project is removed", async () => {
      vi.mocked(removeProject).mockResolvedValue(undefined);
      vi.mocked(fetchProjects).mockResolvedValue([]);
      const { onNoProjects } = renderApp();

      await openProjectMenu(PROJECT);
      await fireEvent.click(screen.getByRole("menuitem", { name: "Remove project" }));
      await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));

      await waitFor(() => expect(onNoProjects).toHaveBeenCalledTimes(1));
    });

    it("keeps the dialog open with the error when removing fails", async () => {
      vi.mocked(removeProject).mockRejectedValue(new Error("registry locked"));
      const { onNoProjects } = renderApp();

      await openProjectMenu(PROJECT);
      await fireEvent.click(screen.getByRole("menuitem", { name: "Remove project" }));
      await fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove" }));

      expect(await within(screen.getByRole("dialog")).findByText("registry locked")).toBeInTheDocument();
      expect(fetchProjects).not.toHaveBeenCalled();
      expect(onNoProjects).not.toHaveBeenCalled();
    });
  });

  it("selects the primary paired worktree when Both is created without a prior selection", async () => {
    const creatingClaude = createWorktree("claude-feature/new", {
      creating: true,
      creationPhase: "creating_worktree",
    });
    const creatingCodex = createWorktree("codex-feature/new", {
      creating: true,
      creationPhase: "creating_worktree",
    });
    const createdClaude = createWorktree("claude-feature/new");
    const createdCodex = createWorktree("codex-feature/new");
    const createResult = deferred<CreateWorktreeResponse>();

    vi.mocked(fetchWorktrees)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([creatingClaude, creatingCodex])
      .mockResolvedValueOnce([createdClaude, createdCodex])
      .mockResolvedValue([createdClaude, createdCodex]);
    vi.mocked(api.createWorktree).mockReturnValueOnce(createResult.promise);

    renderApp();

    await screen.findByText("Select a worktree");

    await openCreateDialog();
    await openCreateSetting("Agent");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Also run Codex" }));
    await nameBranch("feature/new");
    await submitCreateDialog();

    createResult.resolve(createdResult("claude-feature/new", "codex-feature/new"));

    await waitFor(() => {
      expect(fetchWorktrees).toHaveBeenCalledTimes(3);
    });
    expect(screen.getByTitle("claude-feature/new")).toBeInTheDocument();
  });

  it("folds archived worktrees at the bottom until unfolded", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([
      createWorktree("feature/active"),
      createWorktree("feature/archived", { archived: true }),
    ]);

    renderApp();

    await screen.findByRole("button", { name: /^feature\/active\b/i });
    expect(screen.queryByRole("button", { name: /feature\/archived/i })).not.toBeInTheDocument();

    await fireEvent.click(screen.getByRole("button", { name: "Archived (1)" }));

    expect(await screen.findByRole("button", { name: /^feature\/archived\b/i })).toBeInTheDocument();
  });

  it("keeps adopted worktrees active without unfolding unmanaged rows on selection", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([
      createWorktree("main"),
      createWorktree("feature/adopted", { id: "u-0123456789abcdef" }),
      createWorktree("feature/external", { id: "u-fedcba9876543210", managed: false }),
    ]);

    renderApp();

    await fireEvent.click(await screen.findByRole("button", { name: /^feature\/adopted\b/i }));
    expect(screen.getByRole("button", { name: "Unmanaged (1)" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /^feature\/external\b/i })).not.toBeInTheDocument();
  });

  it("labels a row from its context menu", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("main"), createWorktree("feature/other")]);
    vi.mocked(setWorktreeLabel).mockResolvedValue("Other work");

    renderApp();
    await screen.findByTitle("main");
    await fireEvent.click(within(await openRowMenu("feature/other")).getByRole("menuitem", { name: "Edit label…" }));
    await fireEvent.input(screen.getByLabelText("Label"), { target: { value: "Other work" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(setWorktreeLabel).toHaveBeenCalledWith(PROJECT, "wt-feature/other", "Other work"));
  });

  it("keeps the current selection while filtering the worktree list", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([
      createWorktree("main"),
      createWorktree("feature/alpha"),
      createWorktree("feature/beta"),
    ]);

    renderApp();

    const searchInput = await screen.findByRole("searchbox", { name: /search worktrees/i });
    await screen.findByTitle("main");

    await fireEvent.focus(searchInput);
    await fireEvent.input(searchInput, { target: { value: "feature" } });

    expect(screen.getByTitle("main")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^main\b/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^feature\/alpha\b/i })).toBeInTheDocument();
  });

  it("clears the worktree search from the trailing clear button", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("feature/alpha"), createWorktree("feature/beta")]);

    renderApp();

    const searchInput = await screen.findByRole("searchbox", { name: /search worktrees/i });
    await fireEvent.input(searchInput, { target: { value: "alpha" } });
    expect(searchInput).toHaveValue("alpha");

    await fireEvent.click(screen.getByRole("button", { name: /clear worktree search/i }));

    expect(searchInput).toHaveValue("");
  });

  it("archives the selected worktree through the API", async () => {
    vi.mocked(fetchWorktrees)
      .mockResolvedValueOnce([createWorktree("feature/active")])
      .mockResolvedValueOnce([createWorktree("feature/active", { archived: true })])
      .mockResolvedValue([createWorktree("feature/active", { archived: true })]);

    renderApp();

    await screen.findByTitle("feature/active");
    await fireEvent.click(screen.getByTitle("Worktree"));
    await fireEvent.click(screen.getByRole("button", { name: "Archive" }));

    await waitFor(() => {
      expect(api.setWorktreeArchived).toHaveBeenCalledWith({
        params: { id: "wt-feature/active" },
        body: { archived: true },
      });
    });
  });

  it("reconnects the visible terminal after refreshing a stale terminal", async () => {
    localStorage.setItem(`wt-last-selected-worktree:${PROJECT}`, "wt-feature/active");
    const staleWorktree = createWorktree("feature/active", {
      mux: "✓",
      agentName: "codex",
      agentLabel: "Codex",
      agentTerminalStale: true,
    });
    const refreshedWorktree = createWorktree("feature/active", {
      mux: "✓",
      agentName: "codex",
      agentLabel: "Codex",
      agentTerminalStale: false,
    });

    vi.mocked(fetchWorktrees)
      .mockResolvedValueOnce([staleWorktree])
      .mockResolvedValueOnce([refreshedWorktree])
      .mockResolvedValue([refreshedWorktree]);

    renderApp();

    await screen.findByText("Terminal stale");
    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    await fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    await waitFor(() => {
      expect(refreshWorktreeAgentTerminal).toHaveBeenCalledWith(PROJECT, "wt-feature/active");
    });
    await waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(2);
    });
    expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED);
  });

  it("edits the selected worktree label from the header", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("feature/active")]);
    vi.mocked(setWorktreeLabel).mockResolvedValue("Search ranking");

    renderApp();

    await screen.findByTitle("feature/active");
    await fireEvent.click(screen.getByRole("button", { name: "Edit workspace label" }));
    await fireEvent.input(screen.getByLabelText("Label"), {
      target: { value: "Search ranking" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(setWorktreeLabel).toHaveBeenCalledWith(PROJECT, "wt-feature/active", "Search ranking");
    });
    expect(screen.getAllByText("Search ranking").length).toBeGreaterThan(0);
  });

  it("switches a worktree to another profile from the sidebar row menu", async () => {
    vi.mocked(api.fetchConfig).mockResolvedValue(
      createConfig({
        profiles: [{ name: "slim" }, { name: "full" }],
        defaultProfileName: "slim",
      }),
    );
    vi.mocked(fetchWorktrees).mockResolvedValue([createWorktree("feature/active", { profile: "slim", mux: "✓" })]);

    renderApp();

    await screen.findByTitle("feature/active");
    await fireEvent.click(screen.getByRole("button", { name: /actions for feature\/active/i }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Change profile…" }));
    await fireEvent.click(screen.getByRole("radio", { name: "full" }));
    await fireEvent.click(screen.getByRole("button", { name: "Switch" }));

    await waitFor(() => {
      expect(setWorktreeProfile).toHaveBeenCalledWith(PROJECT, "wt-feature/active", "full");
    });
  });

  it("shows a setup message in the Linear panel when LINEAR_API_KEY is missing", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.fetchLinearIssues).mockResolvedValue(createLinearIssuesResponse({ availability: "missing_api_key" }));

    renderApp();

    const toggle = await screen.findByRole("button", { name: /linear/i });
    expect(toggle).toBeInTheDocument();

    await fireEvent.click(toggle);

    expect(
      await screen.findByText(
        (_, element) => element?.textContent === "Set LINEAR_API_KEY to show your assigned Linear issues here.",
      ),
    ).toBeInTheDocument();
  });

  it("shows an empty-state message in the Linear panel when Linear is ready but has no issues", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.fetchLinearIssues).mockResolvedValue(
      createLinearIssuesResponse({ availability: "ready", issues: [] }),
    );

    renderApp();

    const toggle = await screen.findByRole("button", { name: /linear/i });
    expect(toggle).toBeInTheDocument();

    await fireEvent.click(toggle);

    expect(await screen.findByText("No assigned Linear issues right now.")).toBeInTheDocument();
  });

  function createLinearIssue(identifier: string, title: string): LinearIssue {
    return {
      id: identifier,
      identifier,
      title,
      description: null,
      priority: 2,
      priorityLabel: "High",
      url: `https://linear.app/example/issue/${identifier}`,
      branchName: identifier.toLowerCase(),
      dueDate: null,
      updatedAt: "2026-10-01T00:00:00.000Z",
      state: { name: "Todo", color: "#e2e2e2", type: "unstarted" },
      team: { name: "Engineering", key: "ENG" },
      labels: [],
      project: null,
    };
  }

  /** Gives `docs` its own client so its calls are told apart from the others'. */
  function useDocsClient(): typeof api {
    const docs: typeof api = {
      ...api,
      createWorktree: vi.fn(),
      fetchLinearIssues: vi.fn(async () =>
        createLinearIssuesResponse({ issues: [createLinearIssue("DOC-1", "Docs issue")] }),
      ),
    };
    vi.mocked(projectApi).mockImplementation((project) => (project === "docs" ? docs : api));
    return docs;
  }

  it("ties the Linear panel to the current project, from its cache when coming back", async () => {
    useThreeProjects();
    const docs = useDocsClient();
    vi.mocked(api.fetchLinearIssues).mockResolvedValue(
      createLinearIssuesResponse({ issues: [createLinearIssue("WEB-1", "Webmux issue")] }),
    );

    renderApp();
    await fireEvent.click(await screen.findByRole("button", { name: /^Linear \(1\) · webmux\b/ }));
    expect(await screen.findByText("Webmux issue")).toBeInTheDocument();

    await chooseProject("docs");

    expect(await screen.findByRole("button", { name: /^Linear \(1\) · docs\b/ })).toBeInTheDocument();
    expect(await screen.findByText("Docs issue")).toBeInTheDocument();
    expect(screen.queryByText("Webmux issue")).not.toBeInTheDocument();

    const fetches = vi.mocked(api.fetchLinearIssues).mock.calls.length;
    await chooseProject(PROJECT);

    // Straight from the cache: no flash and no refetch within the throttle window.
    expect(screen.getByText("Webmux issue")).toBeInTheDocument();
    expect(api.fetchLinearIssues).toHaveBeenCalledTimes(fetches);
    expect(docs.fetchLinearIssues).toHaveBeenCalledTimes(1);
  });

  it("creates from a Linear issue's details in the project it was opened from", async () => {
    useThreeProjects();
    const docs = useDocsClient();
    vi.mocked(docs.createWorktree).mockResolvedValue(createdResult("doc-1"));

    renderApp();
    await screen.findByTitle("main");
    await chooseProject("docs");
    await fireEvent.click(await screen.findByRole("button", { name: /^Linear \(1\) · docs\b/ }));
    await fireEvent.click(await screen.findByRole("button", { name: /Docs issue/ }));
    const detail = await screen.findByRole("dialog");

    // Shortcuts stay off while the details are open, but the selection can still move.
    await fireEvent.keyDown(window, { key: "ArrowUp", metaKey: true });
    expect(screen.getByRole("button", { name: /^Linear \(1\) · docs\b/ })).toBeInTheDocument();
    await fireEvent.click(rowButton("feature/web"));
    expect(await screen.findByRole("button", { name: /^Linear \(0\) · webmux\b/ })).toBeInTheDocument();

    await fireEvent.click(within(detail).getByRole("button", { name: "Implement" }));
    await screen.findByText("New Worktree");
    await nameBranch("doc-1");
    await submitCreateDialog();

    await waitFor(() => expect(docs.createWorktree).toHaveBeenCalledTimes(1));
    expect(docs.createWorktree).toHaveBeenCalledWith({
      body: expect.objectContaining({ fromLinear: { issueId: "DOC-1" } }),
    });
    expect(api.createWorktree).not.toHaveBeenCalled();
  });

  async function implementIssue(card: HTMLElement): Promise<HTMLElement> {
    await fireEvent.click(card);
    const details = within(await screen.findByRole("dialog"));
    await fireEvent.click(details.getByRole("button", { name: "Implement" }));
    await screen.findByText("New Worktree");
    return screen.getByRole("dialog");
  }

  async function implementLinearIssue(): Promise<void> {
    vi.mocked(api.fetchLinearIssues).mockResolvedValue(
      createLinearIssuesResponse({
        issues: [{ ...createLinearIssue("WEB-1", "Webmux issue"), description: "Issue details" }],
      }),
    );
    vi.mocked(api.createWorktree).mockResolvedValue(createdResult("web-1"));
    renderApp();
    await fireEvent.click(await screen.findByRole("button", { name: /^Linear \(1\) · webmux\b/ }));
    await implementIssue(await screen.findByRole("button", { name: /Webmux issue/ }));
  }

  it("leaves the issue text, branch and mode of an untouched Linear Implement to the server", async () => {
    await implementLinearIssue();

    const prompt = screen.getByLabelText(/Prompt/i);
    expect(prompt).toHaveValue("");
    expect(prompt).toHaveAttribute(
      "placeholder",
      expect.stringMatching(/title and description are included automatically/),
    );
    expect(screen.getByRole("button", { name: "Branch: web-1" })).toBeInTheDocument();
    expect(screen.getByText("or the branch of its linked PR")).toBeInTheDocument();
    await submitCreateDialog();

    await waitFor(() => expect(api.createWorktree).toHaveBeenCalledTimes(1));
    const body = vi.mocked(api.createWorktree).mock.calls[0]?.[0]?.body;
    expect(body).toMatchObject({ fromLinear: { issueId: "WEB-1" } });
    expect(body).not.toHaveProperty("mode");
    expect(body).not.toHaveProperty("branch");
    expect(body).not.toHaveProperty("prompt");
  });

  it("sends the branch and mode of a Linear Implement the user edited, with extra instructions", async () => {
    await implementLinearIssue();

    await fireEvent.input(screen.getByLabelText(/Prompt/i), { target: { value: "Add tests" } });
    await nameBranch("custom/web-1");
    await submitCreateDialog();

    await waitFor(() => expect(api.createWorktree).toHaveBeenCalledTimes(1));
    expect(api.createWorktree).toHaveBeenCalledWith({
      body: expect.objectContaining({
        fromLinear: { issueId: "WEB-1" },
        mode: "new",
        branch: "custom/web-1",
        prompt: "Add tests",
      }),
    });
  });

  describe("Jira", () => {
    const LOGIN = createJiraIssue("ENG-123", "Fix login");

    function ready(...issues: JiraIssue[]): JiraIssuesResponse {
      return { availability: "ready", issues };
    }

    async function openPanel(header: RegExp): Promise<HTMLElement> {
      const toggle = await screen.findByRole("button", { name: header });
      await fireEvent.click(toggle);
      const panel = toggle.parentElement;
      if (!panel) throw new Error("The panel's header has no panel");
      return panel;
    }

    async function implementJiraIssue(panel: HTMLElement): Promise<HTMLElement> {
      return implementIssue(await within(panel).findByRole("button", { name: /Fix login/ }));
    }

    it("shows no panel in a project where Jira is disabled", async () => {
      renderApp();

      await waitFor(() => expect(fetchJiraIssues).toHaveBeenCalledWith(PROJECT));
      await waitFor(() => expect(screen.queryByRole("button", { name: /^Jira/ })).not.toBeInTheDocument());
    });

    it("shows a failed load as an error, and the tickets once a retry works", async () => {
      vi.mocked(fetchJiraIssues)
        .mockRejectedValueOnce(new Error("Jira search failed: failed to search work items"))
        .mockResolvedValue(ready(LOGIN));

      renderApp();
      const panel = within(await openPanel(/^Jira \(failed\) · webmux\b/));
      expect(panel.getByText("Jira search failed: failed to search work items")).toBeInTheDocument();
      expect(panel.queryByText(/No open Jira tickets/)).not.toBeInTheDocument();
      await fireEvent.click(panel.getByRole("button", { name: "Retry" }));

      expect(await panel.findByText("Fix login")).toBeInTheDocument();
      expect(panel.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    });

    it("lets the server resolve the ticket, branch and default agent for an untouched Implement", async () => {
      vi.mocked(fetchJiraIssues).mockResolvedValue(ready({ ...LOGIN, description: "Clear the cookie" }));
      vi.mocked(api.createWorktree).mockResolvedValue(createdResult(LOGIN.branchName));

      renderApp();
      const dialog = within(await implementJiraIssue(await openPanel(/^Jira \(1\) · webmux\b/)));
      expect(dialog.getByLabelText(/Prompt/i)).toHaveValue("");
      expect(dialog.getByRole("button", { name: "Branch: ENG-123-fix-login" })).toBeInTheDocument();
      await submitCreateDialog();

      await waitFor(() => expect(api.createWorktree).toHaveBeenCalledTimes(1));
      expect(vi.mocked(api.createWorktree).mock.calls[0]?.[0]?.body).toEqual({
        fromJira: { issueKey: "ENG-123" },
        profile: "default",
        worktreeId: expect.any(String),
      });
    });

    it("creates in the project named in the dialog, even after a project switch, with the branch and instructions given", async () => {
      useThreeProjects();
      const docs = useDocsClient();
      vi.mocked(fetchJiraIssues).mockResolvedValue(ready(LOGIN));
      vi.mocked(docs.createWorktree).mockResolvedValue(createdResult("my-login-work"));

      renderApp();
      await screen.findByTitle("main");
      await chooseProject("docs");
      const dialog = within(await implementJiraIssue(await openPanel(/^Jira \(1\) · docs\b/)));
      expect(dialog.getByText("in docs")).toBeInTheDocument();

      await fireEvent.input(dialog.getByLabelText(/Prompt/i), { target: { value: "Start with a failing test." } });
      await fireEvent.click(rowButton("feature/web"));
      expect(await screen.findByRole("button", { name: /^Jira \(1\) · webmux\b/ })).toBeInTheDocument();
      expect(dialog.getByText("in docs")).toBeInTheDocument();
      expect(dialog.getByLabelText(/Prompt/i)).toHaveValue("Start with a failing test.");
      await nameBranch("my-login-work");
      await submitCreateDialog();

      await waitFor(() => expect(docs.createWorktree).toHaveBeenCalledTimes(1));
      expect(docs.createWorktree).toHaveBeenCalledWith({
        body: expect.objectContaining({
          fromJira: { issueKey: "ENG-123" },
          mode: "new",
          branch: "my-login-work",
          prompt: "Start with a failing test.",
        }),
      });
      expect(api.createWorktree).not.toHaveBeenCalled();
    });

    it("tells a Jira ticket from a Linear issue with the same key", async () => {
      vi.mocked(fetchJiraIssues).mockResolvedValue(ready(LOGIN));
      vi.mocked(api.fetchLinearIssues).mockResolvedValue(
        createLinearIssuesResponse({ issues: [createLinearIssue("ENG-123", "Write the changelog")] }),
      );
      vi.mocked(api.createWorktree).mockResolvedValue(createdResult("eng-123"));
      const lastBody = () => vi.mocked(api.createWorktree).mock.calls.at(-1)?.[0]?.body;

      renderApp();
      const linear = await openPanel(/^Linear \(1\)/);
      const jira = await openPanel(/^Jira \(1\)/);

      await fireEvent.click(within(jira).getByText("Fix login"));
      const details = within(screen.getByRole("dialog"));
      expect(details.getByRole("link", { name: "ENG-123" })).toHaveAttribute("href", LOGIN.url);
      await fireEvent.click(details.getByRole("button", { name: "Implement" }));
      await screen.findByText("New Worktree");
      await submitCreateDialog();
      await waitFor(() => expect(api.createWorktree).toHaveBeenCalledTimes(1));
      expect(lastBody()).toMatchObject({ fromJira: { issueKey: "ENG-123" } });
      expect(lastBody()).not.toHaveProperty("fromLinear");

      const dialog = await implementIssue(within(linear).getByRole("button", { name: /Write the changelog/ }));
      expect(within(dialog).getByText("Write the changelog")).toBeInTheDocument();
      await submitCreateDialog();
      await waitFor(() => expect(api.createWorktree).toHaveBeenCalledTimes(2));
      expect(lastBody()).toMatchObject({ fromLinear: { issueId: "ENG-123" } });
      expect(lastBody()).not.toHaveProperty("fromJira");
    });

    it("shows the server's message when the lookup fails, asks Jira again, and creates on a retry", async () => {
      const message = "The webmux server is not signed in to Jira. Run `acli jira auth login --web`, then try again.";
      vi.mocked(fetchJiraIssues)
        .mockResolvedValueOnce(ready(LOGIN))
        .mockResolvedValueOnce({ availability: "unauthenticated", issues: [] })
        .mockResolvedValue(ready(LOGIN));
      vi.mocked(api.createWorktree)
        .mockRejectedValueOnce(new Error(message))
        .mockResolvedValue(createdResult(LOGIN.branchName));

      renderApp();
      const panel = await openPanel(/^Jira \(1\) · webmux\b/);
      await implementJiraIssue(panel);
      await submitCreateDialog();
      expect(await screen.findByText(`Failed to create: ${message}`)).toBeInTheDocument();
      await fireEvent.click(await within(panel).findByRole("button", { name: "Check again" }));

      await implementJiraIssue(panel);
      await submitCreateDialog();
      await waitFor(() => expect(api.createWorktree).toHaveBeenCalledTimes(2));
      expect(vi.mocked(api.createWorktree).mock.calls[1]?.[0]?.body).toMatchObject({
        fromJira: { issueKey: "ENG-123" },
      });
      expect(fetchJiraIssues).toHaveBeenCalledTimes(3);
    });
  });

  it("saves the selected agent as the project default after creating a worktree", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.createWorktree).mockResolvedValue(createdResult("feature/new"));
    vi.mocked(api.updateDefaultAgent).mockResolvedValue(
      createConfig({ defaultAgentId: "codex", localDefaultAgentId: "codex" }),
    );
    renderApp();

    await openCreateDialog();
    expect(screen.queryByRole("checkbox", { name: /default for this project/ })).not.toBeInTheDocument();
    await openCreateSetting("Agent");
    await fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Codex" }));
    const setDefault = screen.getByRole("checkbox", { name: "Make Codex the default for this project" });
    expect(setDefault).not.toBeChecked();
    await fireEvent.click(setDefault);
    expect(api.updateDefaultAgent).not.toHaveBeenCalled();
    await nameBranch("feature/new");
    await submitCreateDialog();

    await waitFor(() => expect(api.updateDefaultAgent).toHaveBeenCalledWith({ body: { agent: "codex" } }));
    expect(api.createWorktree).toHaveBeenCalledWith({ body: expect.objectContaining({ agents: ["codex"] }) });
  });

  it("shows prefixed branch previews when multiple agents are selected", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([]);

    renderApp();

    await openCreateDialog();

    await openCreateSetting("Agent");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Also run Codex" }));
    await nameBranch("feature/new");

    expect(screen.getByText("claude-feature/new")).toBeInTheDocument();
    expect(screen.getByText("codex-feature/new")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /default for this project/ })).not.toBeInTheDocument();
  });

  it("submits multi-agent worktree creation when multiple agents are selected", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.createWorktree).mockResolvedValue(createdResult("claude-feature/new", "codex-feature/new"));

    renderApp();

    await openCreateDialog();

    await openCreateSetting("Agent");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Also run Codex" }));
    await nameBranch("feature/new");
    await submitCreateDialog();

    await waitFor(() => {
      expect(api.createWorktree).toHaveBeenCalledWith({
        body: {
          mode: "new",
          branch: "feature/new",
          profile: "default",
          agents: ["claude", "codex"],
          worktreeId: expect.any(String),
        },
      });
    });
  });

  it("shows the server default, leaves agent resolution to the server, and submits an explicit base branch", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.fetchConfig).mockResolvedValue(createConfig({ defaultAgentId: "codex" }));
    localStorage.setItem("wt-default-agents", '["claude"]');
    vi.mocked(api.fetchBaseBranches).mockResolvedValue({ branches: [{ name: "release/base" }] });
    vi.mocked(api.createWorktree).mockResolvedValue(createdResult("feature/from-release"));

    renderApp();

    await openCreateDialogWithBaseAndSubmit("feature/from-release", "release/base", "Codex");

    await waitFor(() => {
      expect(api.createWorktree).toHaveBeenCalledWith({
        body: {
          mode: "new",
          branch: "feature/from-release",
          baseBranch: "release/base",
          profile: "default",
          worktreeId: expect.any(String),
        },
      });
    });
  });

  it("checks out an existing branch, with a single agent", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.fetchAvailableBranches).mockResolvedValue({ branches: [{ name: "feature/old" }] });
    vi.mocked(api.createWorktree).mockResolvedValue(createdResult("feature/old"));

    renderApp();
    await openCreateDialog();
    await openCreateSetting("Branch");
    await fireEvent.click(await screen.findByRole("button", { name: "feature/old" }));

    expect(screen.getByText("Checks out feature/old with Claude")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Base branch/ })).not.toBeInTheDocument();
    await openCreateSetting("Agent");
    expect(screen.getByRole("menuitem", { name: "Also run Codex" })).toBeDisabled();
    await submitCreateDialog();

    await waitFor(() =>
      expect(api.createWorktree).toHaveBeenCalledWith({
        body: { mode: "existing", branch: "feature/old", profile: "default", worktreeId: expect.any(String) },
      }),
    );
  });

  it("offers no existing branch once several agents are picked", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.fetchAvailableBranches).mockResolvedValue({ branches: [{ name: "feature/old" }] });

    renderApp();
    await openCreateDialog();
    await openCreateSetting("Agent");
    await fireEvent.click(screen.getByRole("menuitem", { name: "Also run Codex" }));
    await openCreateSetting("Branch");

    expect(screen.getByText("With several agents, each one gets its own new branch.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "feature/old" })).not.toBeInTheDocument();
  });

  it("keeps a typed branch name when Create is clicked straight away, and drops it on Escape", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.createWorktree).mockResolvedValue(createdResult("fix-login"));

    renderApp();
    await openCreateDialog();
    const escape = createEvent.keyDown(await typeBranchName("dropped"), { key: "Escape" });
    await fireEvent(screen.getByLabelText("Branch name"), escape);
    // Else the browser would also close the dialog.
    expect(escape.defaultPrevented).toBe(true);
    expect(screen.queryByLabelText("Branch name")).not.toBeInTheDocument();
    expect(screen.queryByText("dropped")).not.toBeInTheDocument();

    await typeBranchName("fix login");
    await submitCreateDialog();
    await waitFor(() =>
      expect(api.createWorktree).toHaveBeenCalledWith({
        body: expect.objectContaining({ mode: "new", branch: "fix-login" }),
      }),
    );
  });

  it("caches branch lists across dialog openings and only fetches each mode once", async () => {
    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.fetchAvailableBranches)
      .mockResolvedValueOnce({ branches: [{ name: "feature/local-only" }] })
      .mockResolvedValueOnce({ branches: [{ name: "feature/local-only" }, { name: "feature/remote-only" }] });
    vi.mocked(api.fetchBaseBranches).mockResolvedValue({ branches: [{ name: "main" }] });

    renderApp();

    await openCreateDialog();

    await waitFor(() => {
      expect(api.fetchAvailableBranches).toHaveBeenCalledTimes(1);
      expect(api.fetchAvailableBranches).toHaveBeenCalledWith({ query: { includeRemote: false } });
      expect(api.fetchBaseBranches).toHaveBeenCalledTimes(1);
    });

    await openCreateSetting("Branch");
    await fireEvent.click(await screen.findByRole("switch", { name: /include remote branches/i }));

    await waitFor(() => {
      expect(api.fetchAvailableBranches).toHaveBeenCalledTimes(2);
      expect(api.fetchAvailableBranches).toHaveBeenLastCalledWith({ query: { includeRemote: true } });
    });

    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await openCreateDialog();

    await waitFor(() => {
      expect(api.fetchAvailableBranches).toHaveBeenCalledTimes(2);
      expect(api.fetchBaseBranches).toHaveBeenCalledTimes(1);
    });

    await openCreateSetting("Branch");
    await fireEvent.click(await screen.findByRole("switch", { name: /include remote branches/i }));

    await waitFor(() => {
      expect(api.fetchAvailableBranches).toHaveBeenCalledTimes(2);
      expect(api.fetchBaseBranches).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps the current branch list visible while remote branches are loading", async () => {
    const remoteBranches = deferred<Array<{ name: string }>>();

    vi.mocked(fetchWorktrees).mockResolvedValue([]);
    vi.mocked(api.fetchAvailableBranches)
      .mockResolvedValueOnce({ branches: [{ name: "feature/local-only" }] })
      .mockReturnValueOnce(remoteBranches.promise.then((branches) => ({ branches })));

    renderApp();

    await openCreateDialog();
    await openCreateSetting("Branch");

    expect(await screen.findByRole("button", { name: "feature/local-only" })).toBeInTheDocument();

    await fireEvent.click(await screen.findByRole("switch", { name: /include remote branches/i }));

    expect(screen.getByRole("button", { name: "feature/local-only" })).toBeInTheDocument();
    expect(screen.getByText("Updating...")).toBeInTheDocument();

    remoteBranches.resolve([{ name: "feature/local-only" }, { name: "feature/remote-only" }]);

    expect(await screen.findByRole("button", { name: "feature/remote-only" })).toBeInTheDocument();
  });
});
