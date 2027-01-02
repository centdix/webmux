import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Server } from "bun";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectsRegistry } from "../adapters/projects-registry";
import type { ProjectEntry } from "../domain/projects";
import { createHubRoutes, type HubRoutesDeps } from "../hub-routes";
import type { ProjectApp } from "../project-app";
import { BrowserRelay } from "../services/browser-relay-service";
import { CustomAgentsStore } from "../services/custom-agents-store";
import { loadGlobalSettingsStore } from "../services/global-settings-store";
import { DashboardActivityTracker } from "../services/dashboard-activity";
import { NotificationHub } from "../services/notification-hub-service";
import { ProjectManager } from "../services/project-manager";
import type { WsData } from "../sockets/protocol";

function fakeRegistry(): ProjectsRegistry {
  const entries: ProjectEntry[] = [];
  return {
    list: (): ProjectEntry[] => [...entries],
    add: (entry: ProjectEntry): void => {
      entries.push(entry);
    },
    remove: (): void => {},
  };
}

function fakeApp(prefix: string, turns: ReturnType<ProjectApp["activeChatTurns"]> = []): ProjectApp {
  return {
    prefix,
    routes: {},
    wsHandlers: { open: (): void => {}, message: (): void => {}, close: (): void => {} },
    readWorktrees: async () => ({ worktrees: [], pendingCreations: [] }),
    startLight: (): void => {},
    stopLight: (): void => {},
    dispose: (): void => {},
    activeChatTurns: () => turns,
  };
}

let tempDir: string;
let server: Server<WsData>;
let state: HubRoutesDeps["state"];
let manager: ProjectManager<{ config: { name: string } }>;
let reloads: number;
let registry: ProjectsRegistry;

function url(path: string): string {
  return `http://localhost:${server.port}${path}`;
}

function addProject(path: string): Promise<Response> {
  return fetch(url("/api/projects"), { method: "POST", body: JSON.stringify({ path }) });
}

beforeEach(() => {
  tempDir = realpathSync(mkdtempSync(join(tmpdir(), "webmux-hub-routes-")));
  reloads = 0;
  registry = fakeRegistry();
  state = {
    apps: new Map(),
    openSockets: new Map(),
    dashboardActivity: new DashboardActivityTracker(),
    notificationHub: new NotificationHub(),
    customAgentsStore: new CustomAgentsStore({
      path: join(tempDir, "config.yaml"),
      agents: {},
      read: () => ({}),
      write: async () => ({}),
    }),
    globalSettingsStore: loadGlobalSettingsStore(join(tempDir, "config.yaml")),
    browserRelay: new BrowserRelay(),
  };
  manager = new ProjectManager({
    registry,
    port: 5111,
    resolveRoot: (path) => path,
    createRuntime: ({ projectDir }) => ({ config: { name: `name:${projectDir}` } }),
    createLoops: (project) => {
      state.apps.set(project.prefix, fakeApp(project.prefix));
      return {
        startLight: (): void => {},
        stopLight: (): void => {},
        dispose: (): void => {
          state.apps.delete(project.prefix);
        },
      };
    },
  });
  server = Bun.serve<WsData>({
    port: 0,
    routes: createHubRoutes({ state, manager, reloadRoutes: () => reloads++ }),
    fetch: () => new Response("not found", { status: 404 }),
  });
});

afterEach(() => {
  server.stop(true);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("hub project routes", () => {
  it("rejects a path that is not a git repository", async () => {
    const res = await addProject(tempDir);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `Not a git repository: ${tempDir}` });
    expect(manager.list()).toEqual([]);
  });

  it("adds a git repo once, writing its default config, and serves it", async () => {
    Bun.spawnSync(["git", "init", "-q", tempDir]);

    const first = await addProject(` ${tempDir} `);
    const second = await addProject(tempDir);

    const configPath = join(tempDir, ".webmux.yaml");
    const prefix = manager.list()[0]?.prefix;
    expect(await first.json()).toEqual({
      project: { prefix, name: `name:${tempDir}`, path: tempDir, active: false },
      createdConfig: true,
      configPath,
    });
    expect(existsSync(configPath)).toBe(true);
    expect((await second.json()).createdConfig).toBe(false);
    expect(manager.list()).toHaveLength(1);
    expect(reloads).toBe(1);
  });

  it("persists a project already served ephemerally without reloading routes", async () => {
    Bun.spawnSync(["git", "init", "-q", tempDir]);
    manager.addEphemeral(tempDir);

    const res = await addProject(tempDir);

    expect(res.status).toBe(200);
    expect(registry.list().map((entry) => entry.path)).toEqual([tempDir]);
    expect(manager.list()).toHaveLength(1);
    expect(reloads).toBe(0);
  });

  it("removes a served project and 404s an unknown one", async () => {
    Bun.spawnSync(["git", "init", "-q", tempDir]);
    await addProject(tempDir);
    const prefix = manager.list()[0]?.prefix ?? "";

    const removed = await fetch(url(`/api/projects/${prefix}`), { method: "DELETE" });
    const missing = await fetch(url(`/api/projects/${prefix}`), { method: "DELETE" });

    expect(removed.status).toBe(200);
    expect(manager.list()).toEqual([]);
    expect(state.apps.has(prefix)).toBe(false);
    expect(reloads).toBe(2);
    expect(missing.status).toBe(404);
  });

  it("404s an unknown prefix containing an encoded %", async () => {
    const res = await fetch(url("/api/projects/a%25b"), { method: "DELETE" });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Project not found" });
  });
});

describe("hub worktree listing", () => {
  it("records the origin the dashboard polled from", async () => {
    expect(state.dashboardActivity.origin()).toBeNull();

    await fetch(url("/api/projects/worktrees"), { headers: { Host: "dash.example:8443" } });

    expect(state.dashboardActivity.origin()).toBe("http://dash.example:8443");
  });

  it("records the origin a TLS-terminating proxy forwarded", async () => {
    await fetch(url("/api/projects/worktrees"), {
      headers: {
        Host: "127.0.0.1:5111",
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "vps.tailnet.ts.net:8443",
      },
    });

    expect(state.dashboardActivity.origin()).toBe("https://vps.tailnet.ts.net:8443");
  });
});

describe("hub chat turns", () => {
  it("lists the chat turns in flight of every served project", async () => {
    Bun.spawnSync(["git", "init", "-q", tempDir]);
    await addProject(tempDir);
    const prefix = manager.list()[0]?.prefix ?? "";
    state.apps.set(prefix, fakeApp(prefix, [{ worktreeId: "wt-a", branch: "feature/a", waiting: true }]));

    const res = await fetch(url("/api/chat/turns"));

    expect(await res.json()).toEqual({
      turns: [{ project: prefix, worktreeId: "wt-a", branch: "feature/a", waiting: true }],
    });
  });
});

describe("hub custom agent routes", () => {
  it("rejects a blank agent id with a 400", async () => {
    const res = await fetch(url("/api/agents/%20"), { method: "DELETE" });

    expect(res.status).toBe(400);
  });
});

describe("hub settings routes", () => {
  it("serves the global settings and keeps a change in the global config file", async () => {
    expect(await (await fetch(url("/api/settings"))).json()).toEqual({ defaultAgentMode: "terminal" });

    const res = await fetch(url("/api/settings"), {
      method: "PUT",
      body: JSON.stringify({ defaultAgentMode: "chat" }),
    });

    expect(await res.json()).toEqual({ defaultAgentMode: "chat" });
    expect(await (await fetch(url("/api/settings"))).json()).toEqual({ defaultAgentMode: "chat" });
    expect(await Bun.file(join(tempDir, "config.yaml")).text()).toBe("defaultAgentMode: chat\n");
  });

  it("rejects an unknown mode with a 400", async () => {
    const res = await fetch(url("/api/settings"), { method: "PUT", body: JSON.stringify({ defaultAgentMode: "tui" }) });

    expect(res.status).toBe(400);
  });
});
