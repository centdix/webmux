import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppNotification, InitialProject, NotificationDismissal, ProjectWorktreeSnapshot } from "./types";

/**
 * Every project-scoped call names its project explicitly — `api.ts` holds no
 * "active project". Regression guard for the WebSocket / upload / SSE URLs,
 * which must be scoped under `/api/projects/<prefix>` like every other request.
 */
async function loadApi(): Promise<typeof import("./api")> {
  vi.resetModules();
  return import("./api");
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("project-scoped network calls", () => {
  it("targets each project's own base path through the same module (no hidden global)", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request) => jsonResponse({ worktrees: [] }));
    vi.stubGlobal("fetch", fetchMock);

    const api = await loadApi();
    await api.projectApi("alpha").fetchWorktrees();
    await api.projectApi("beta").fetchWorktrees();
    await api.projectApi("alpha").fetchWorktrees();

    expect(fetchMock.mock.calls.map(([input]) => urlOf(input))).toEqual([
      "/api/projects/alpha/worktrees",
      "/api/projects/beta/worktrees",
      "/api/projects/alpha/worktrees",
    ]);
    expect(api.projectApi("alpha")).toBe(api.projectApi("alpha"));
    expect(api.projectApi("alpha")).not.toBe(api.projectApi("beta"));
    expect(window.location.pathname).toBe("/");
  });

  it("sends custom agent calls to the global hub routes, not a project", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request) => jsonResponse({ agents: [] }));
    vi.stubGlobal("fetch", fetchMock);

    const api = await loadApi();
    await api.fetchAgents();

    expect(fetchMock.mock.calls.map(([input]) => urlOf(input))).toEqual(["/api/agents"]);
  });

  it("terminalSocketUrl points at the project's terminal socket for the worktree id", async () => {
    const api = await loadApi();

    expect(api.terminalSocketUrl("myproject", "wt-1")).toBe(
      `ws://${window.location.host}/api/projects/myproject/ws/wt-1`,
    );
  });

  it("uploadFiles posts under the given project", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ uploaded: [], dir: "x" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const api = await loadApi();
    await api.uploadFiles("myproject", "wt-1", [new File(["a"], "a.txt")]);

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/myproject/worktrees/wt-1/upload",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("fetchJiraIssues asks the given project", async () => {
    const response = { availability: "unauthenticated", issues: [] };
    const fetchMock = vi.fn(async (_input: string | URL | Request) => jsonResponse(response));
    vi.stubGlobal("fetch", fetchMock);

    const api = await loadApi();

    expect(await api.fetchJiraIssues("myproject")).toEqual(response);
    expect(fetchMock.mock.calls.map(([input]) => urlOf(input))).toEqual(["/api/projects/myproject/jira/issues"]);
  });

  it("addresses tab calls by worktree id", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) =>
      urlOf(input).endsWith("/tabs")
        ? new Response(JSON.stringify({ tab: {} }), { status: 201, headers: { "content-type": "application/json" } })
        : jsonResponse({ ok: true }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const api = await loadApi();
    await api.createWorktreeTab("myproject", "wt-1");
    await api.selectWorktreeTab("myproject", "wt-1", "fork-1");
    await api.deleteWorktreeTab("myproject", "wt-1", "fork-1");

    const base = "/api/projects/myproject";
    expect(fetchMock.mock.calls.map(([input]) => urlOf(input))).toEqual([
      `${base}/worktrees/wt-1/tabs`,
      `${base}/worktrees/wt-1/tabs/fork-1/select`,
      `${base}/worktrees/wt-1/tabs/fork-1`,
    ]);
  });
});

function snapshot(branch: string): ProjectWorktreeSnapshot {
  return {
    id: `wt-${branch}`,
    branch,
    label: null,
    path: `/repo/${branch}`,
    dir: `/repo/${branch}`,
    managed: true,
    archived: false,
    profile: null,
    agentName: null,
    agentLabel: null,
    agentTerminalStale: false,
    agentMode: "terminal",
    agentWaiting: false,
    mux: false,
    dirty: false,
    unpushed: false,
    paneCount: 0,
    status: "idle",
    elapsed: "",
    services: [],
    prs: [],
    linearIssue: null,
    creation: null,
    tabs: [],
    activeTabId: null,
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

describe("agent chat calls", () => {
  it("addresses the ACP chat and mode routes by worktree id", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ cancelled: true }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const api = await loadApi();
    await api.attachAgentChat("myproject", "wt-1");
    await api.fetchAgentChatHistory("myproject", "wt-1", 50, 20);
    await api.fetchAgentChatSubagent("myproject", "wt-1", "toolu_1");
    await api.sendAgentChatMessage("myproject", "wt-1", "hi");
    await api.sendAgentChatMessage("myproject", "wt-1", "now", "steer");
    await api.editAgentChatQueuedMessage("myproject", "wt-1", "q1", "edited");
    await api.cancelAgentChatQueuedMessage("myproject", "wt-1", "q1");
    await api.sendAgentChatQueuedMessage("myproject", "wt-1", "q1");
    await api.cancelAgentChatTurn("myproject", "wt-1");
    await api.answerAgentChatPermission("myproject", "wt-1", "perm:1", "allow");
    await api.answerAgentChatElicitation("myproject", "wt-1", "elicit:1", { action: "decline" });
    await api.setAgentChatConfigOption("myproject", "wt-1", "mode", "plan");
    await api.setWorktreeAgentMode("myproject", "wt-1", { mode: "terminal", interrupt: true });

    const base = "/api/projects/myproject/agents/worktrees/wt-1";
    expect(fetchMock.mock.calls.map(([input]) => urlOf(input))).toEqual([
      `${base}/chat/attach`,
      `${base}/chat/history?before=50&limit=20`,
      `${base}/chat/subagents/toolu_1`,
      `${base}/chat/messages`,
      `${base}/chat/messages`,
      `${base}/chat/queue/q1`,
      `${base}/chat/queue/q1`,
      `${base}/chat/queue/q1/send`,
      `${base}/chat/cancel`,
      `${base}/chat/permissions/perm%3A1`,
      `${base}/chat/elicitations/elicit%3A1`,
      `${base}/chat/config`,
      `${base}/mode`,
    ]);
    expect(fetchMock.mock.calls.at(-1)?.[1]?.body).toBe(JSON.stringify({ mode: "terminal", interrupt: true }));
    expect(fetchMock.mock.calls.slice(3, 7).map(([, init]) => [init?.method, init?.body])).toEqual([
      ["POST", JSON.stringify({ text: "hi" })],
      ["POST", JSON.stringify({ text: "now", mode: "steer" })],
      ["PATCH", JSON.stringify({ text: "edited" })],
      ["DELETE", undefined],
    ]);
  });

  it("setWorktreeAgentMode throws an ApiError carrying the 409", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "A turn is running" }), { status: 409 })),
    );
    const api = await loadApi();
    const { ApiError } = await import("@webmux/api-contract");

    const failure = await api.setWorktreeAgentMode("myproject", "wt-1", { mode: "terminal" }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 409, message: "A turn is running" });
  });
});

describe("addProject", () => {
  it("posts the path and returns the project with whether a default config was written", async () => {
    const response = {
      project: { prefix: "x", name: "X", path: "/repo/x", active: false },
      createdConfig: true,
      configPath: "/repo/x/.webmux.yaml",
    };
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(urlOf(input)).toMatch(/\/api\/projects$/);
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ path: "/repo/x" });
      return jsonResponse(response);
    });
    vi.stubGlobal("fetch", fetchMock);

    const api = await loadApi();

    expect(await api.addProject("/repo/x")).toEqual(response);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("notifications", () => {
  type Listener = (e: MessageEvent) => void;

  function stubEventSource(): { urls: string[]; emit: (event: string, data: unknown) => void } {
    const urls: string[] = [];
    const listeners = new Map<string, Listener>();
    class MockEventSource {
      constructor(url: string) {
        urls.push(url);
      }
      addEventListener(event: string, listener: Listener): void {
        listeners.set(event, listener);
      }
      close(): void {}
    }
    vi.stubGlobal("EventSource", MockEventSource);
    return {
      urls,
      emit: (event, data) => listeners.get(event)?.(new MessageEvent(event, { data: JSON.stringify(data) })),
    };
  }

  function notification(project: string, id: number): AppNotification {
    return {
      id,
      project,
      worktreeId: "wt-main",
      branch: "main",
      type: "agent_stopped",
      message: "Agent stopped on main",
      timestamp: 1,
    };
  }

  it("subscribeNotifications opens the hub stream", async () => {
    const source = stubEventSource();
    const api = await loadApi();
    api.subscribeNotifications(
      () => {},
      () => {},
    );

    expect(source.urls).toEqual(["/api/notifications/stream"]);
  });

  it("subscribeNotifications delivers every project's events", async () => {
    const source = stubEventSource();
    const api = await loadApi();
    const initial: AppNotification[] = [];
    const live: AppNotification[] = [];
    const dismissed: NotificationDismissal[] = [];
    api.subscribeNotifications(
      (n) => live.push(n),
      (d) => dismissed.push(d),
      (n) => initial.push(n),
    );

    source.emit("initial", notification("other", 1));
    source.emit("initial", notification("myproject", 1));
    source.emit("notification", notification("other", 3));
    source.emit("dismiss", { project: "other", id: 4 });
    source.emit("notification", { malformed: true });

    expect(initial.map((n) => [n.project, n.id])).toEqual([
      ["other", 1],
      ["myproject", 1],
    ]);
    expect(live.map((n) => [n.project, n.id])).toEqual([["other", 3]]);
    expect(dismissed).toEqual([{ project: "other", id: 4 }]);
  });

  it("fetchAllProjectWorktrees preserves each worktree's project, id, and management status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          projects: [
            {
              prefix: "alpha",
              name: "Alpha",
              worktrees: [
                { ...snapshot("adopted"), id: "u-0123456789abcdef" },
                { ...snapshot("external"), id: "u-fedcba9876543210", managed: false },
              ],
              pendingCreations: [],
              error: null,
            },
            { prefix: "beta", name: "Beta", worktrees: [], pendingCreations: [], error: "boom" },
          ],
        }),
      ),
    );
    const api = await loadApi();

    const projects = await api.fetchAllProjectWorktrees();

    expect(projects.map((p) => [p.prefix, p.error, p.worktrees.map((w) => [w.project, w.id, w.managed])])).toEqual([
      [
        "alpha",
        null,
        [
          ["alpha", "u-0123456789abcdef", true],
          ["alpha", "u-fedcba9876543210", false],
        ],
      ],
      ["beta", "boom", []],
    ]);
  });

  it("fetchAllProjectWorktrees keeps the agent mode and whether a chat waits", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          projects: [
            {
              prefix: "alpha",
              name: "Alpha",
              worktrees: [
                { ...snapshot("chat"), agentMode: "chat", agentWaiting: true },
                { ...snapshot("docker"), agentMode: null },
              ],
              pendingCreations: [],
              error: null,
            },
          ],
        }),
      ),
    );
    const api = await loadApi();

    const projects = await api.fetchAllProjectWorktrees();

    expect(projects[0]?.worktrees.map((w) => [w.agentMode, w.agentWaiting])).toEqual([
      ["chat", true],
      [null, false],
    ]);
  });

  it("fetchAllProjectWorktrees keeps the linked Jira ticket, null from a server that does not send it", async () => {
    const jiraIssue = {
      key: "WEB2-45",
      url: "https://webmux-test.atlassian.net/browse/WEB2-45",
      status: { name: "To Do", category: "new" as const },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          projects: [
            {
              prefix: "alpha",
              name: "Alpha",
              worktrees: [{ ...snapshot("web2-45-upload"), jiraIssue }, snapshot("older")],
              pendingCreations: [],
              error: null,
            },
          ],
        }),
      ),
    );
    const api = await loadApi();

    const projects = await api.fetchAllProjectWorktrees();

    expect(projects[0]?.worktrees.map((w) => w.jiraIssue)).toEqual([jiraIssue, null]);
  });

  it("fetchAllProjectWorktrees tags each creation still naming its branch with its project", async () => {
    const pending = {
      id: "wt-naming",
      profile: "default",
      agentName: "claude",
      agentLabel: "Claude",
      phase: "naming_branch",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          projects: [{ prefix: "alpha", name: "Alpha", worktrees: [], pendingCreations: [pending], error: null }],
        }),
      ),
    );
    const api = await loadApi();

    const projects = await api.fetchAllProjectWorktrees();

    expect(projects[0]?.pendingCreations).toEqual([{ ...pending, project: "alpha" }]);
  });

  it("fetchAllProjectWorktrees reports the focused project only when given", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request) => jsonResponse({ projects: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const api = await loadApi();

    await api.fetchAllProjectWorktrees("alpha");
    await api.fetchAllProjectWorktrees();

    expect(fetchMock.mock.calls.map(([input]) => urlOf(input))).toEqual([
      "/api/projects/worktrees?focus=alpha",
      "/api/projects/worktrees",
    ]);
  });

  it("dismissNotification posts to the notification's own project", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const api = await loadApi();
    await api.dismissNotification(notification("other", 7));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/other/notifications/7/dismiss",
      expect.objectContaining({ method: "POST" }),
    );
  });
});

describe("resolveInitialProject", () => {
  function stubProjects(prefixes: string[]): void {
    const projects = prefixes.map((prefix) => ({ prefix, name: prefix, path: `/repos/${prefix}`, active: false }));
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify({ projects }), { headers: { "content-type": "application/json" } }),
      ),
    );
  }

  async function resolve(): Promise<InitialProject> {
    return (await loadApi()).resolveInitialProject();
  }

  it("prefers the hash project, then the last project, then the first one", async () => {
    stubProjects(["alpha", "beta", "gamma"]);
    localStorage.setItem("wt-last-project", "beta");

    window.history.replaceState(null, "", "/#gamma/feat/x");
    expect(await resolve()).toEqual({ kind: "project", prefix: "gamma" });

    window.history.replaceState(null, "", "/");
    expect(await resolve()).toEqual({ kind: "project", prefix: "beta" });

    localStorage.clear();
    expect(await resolve()).toEqual({ kind: "project", prefix: "alpha" });
  });

  it("reports none when no project is registered", async () => {
    stubProjects([]);

    expect(await resolve()).toEqual({ kind: "none" });
  });

  it("reports an error instead of none when the list fails to load", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "boom" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    expect((await resolve()).kind).toBe("error");
  });
});

describe("worktree artifacts", () => {
  it("lists artifacts through the project-scoped API", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request) => jsonResponse({ artifacts: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const api = await loadApi();

    expect(await api.fetchWorktreeArtifacts("webmux", "wt 1")).toEqual([]);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/api/projects/webmux/worktrees/wt%201/artifacts");
  });

  it("reads raw content and the mtime header", async () => {
    const fetchMock = vi.fn(
      async (_input: string | URL | Request) =>
        new Response("<h1>hi</h1>", { headers: { "X-Artifact-Mtime": "1234.5" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const api = await loadApi();

    expect(await api.fetchWorktreeArtifactContent("webmux", "wt_1", "plan")).toEqual({
      content: "<h1>hi</h1>",
      mtimeMs: 1234.5,
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/projects/webmux/worktrees/wt_1/artifacts/plan/content");
  });

  it("reads image content as a blob without decoding its bytes as text", async () => {
    const bytes = Uint8Array.of(137, 80, 78, 71);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(bytes, { headers: { "Content-Type": "image/png", "X-Artifact-Mtime": "42" } })),
    );
    const api = await loadApi();

    const { content, mtimeMs } = await api.fetchWorktreeArtifactContent("webmux", "wt_1", "screenshot");
    expect(mtimeMs).toBe(42);
    if (typeof content === "string") throw new Error("Expected a blob");
    expect(content.type).toBe("image/png");
    expect(new Uint8Array(await content.arrayBuffer())).toEqual(bytes);
  });

  it("surfaces the server error when the content cannot be read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "Artifact file is missing: /a.md" }), { status: 404 })),
    );
    const api = await loadApi();

    await expect(api.fetchWorktreeArtifactContent("webmux", "wt_1", "plan")).rejects.toThrow(
      "Artifact file is missing: /a.md",
    );
  });
});
