import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectApiPaths, projectContract } from "@webmux/api-contract";
import { AcpAdapterRegistry } from "../adapters/acp-process";
import { BunPortProbe, canBind } from "../adapters/port-probe";
import { createPortRegistry } from "../adapters/port-registry";
import { createProjectApp } from "../project-app";
import { resolveWorktreeAgentMode } from "../project-context";
import { createWebmuxRuntime } from "../runtime";
import { CustomAgentsStore } from "../services/custom-agents-store";
import { GlobalSettingsStore } from "../services/global-settings-store";
import { DashboardActivityTracker } from "../services/dashboard-activity";
import { PortRegistrationService } from "../services/port-registration-service";
import type { WsData } from "../sockets/protocol";

describe("createProjectApp", () => {
  const dirs: string[] = [];

  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeApp() {
    const projectDir = await mkdtemp(join(tmpdir(), "webmux-project-app-"));
    dirs.push(projectDir);
    Bun.spawnSync(["git", "init", "-q"], { cwd: projectDir });
    const customAgents = new CustomAgentsStore({
      path: join(projectDir, "agents.yaml"),
      agents: {},
      read: () => ({}),
      write: async () => ({}),
    });
    const portRegistrationService = new PortRegistrationService({
      registry: createPortRegistry(join(projectDir, "ports.json")),
      portProbe: new BunPortProbe(),
      canBind,
    });
    const runtime = createWebmuxRuntime({
      projectDir,
      port: 0,
      prefix: "test",
      portRegistrations: portRegistrationService,
      globalSettings: new GlobalSettingsStore({
        path: join(projectDir, "config.yaml"),
        defaultAgentMode: "terminal",
        writeDefaultAgentMode: async () => {},
      }),
      customAgents,
    });

    const { routes } = createProjectApp(runtime, "test", {
      requestedPort: 0,
      portRegistrationService,
      dashboardActivity: new DashboardActivityTracker(),
      linearClaimedIssues: new Map(),
      acpAdapters: new AcpAdapterRegistry(join(projectDir, "acp-adapters.json")),
    });
    return { runtime, routes };
  }

  it("mounts a handler for every project API path, with the contract's method", async () => {
    const { routes } = await makeApp();
    // Declared before its handler (docs/jira-cloud-plan.md, step 3). Once mounted it fails here: empty the list then.
    const notMountedYet: string[] = [projectApiPaths.fetchJiraIssues];

    expect(notMountedYet).toEqual(Object.values(projectApiPaths).filter((path) => routes[path] === undefined));
    for (const { method, path } of Object.values(projectContract)) {
      if (notMountedYet.includes(path)) continue;
      const entry = routes[path];
      expect(typeof entry === "object" && typeof entry[method], `${method} ${path}`).toBe("function");
    }
  });

  it("registers a port for a worktree still being created, so a postCreate hook can", async () => {
    const { runtime, routes } = await makeApp();
    runtime.worktreeCreationTracker.set({
      worktreeId: "wt-new",
      profile: "default",
      agent: "claude",
      phase: "naming_branch",
    });
    const server = Bun.serve<WsData>({ port: 0, routes, fetch: () => new Response("not found", { status: 404 }) });
    try {
      const response = await fetch(`http://localhost:${server.port}/worktrees/wt-new/ports`, {
        method: "POST",
        body: JSON.stringify({ label: "app" }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ label: "app", port: expect.any(Number) });
    } finally {
      await server.stop(true);
    }
  });

  it("creates no worktree from a Jira ticket it cannot read, or from two tickets at once", async () => {
    const { runtime, routes } = await makeApp();
    const createWorktrees = spyOn(runtime.lifecycleService, "createWorktrees").mockResolvedValue({
      worktrees: [{ worktreeId: "wt-new", branch: "plain" }],
    });
    const server = Bun.serve<WsData>({ port: 0, routes, fetch: () => new Response("not found", { status: 404 }) });
    try {
      const create = (body: Record<string, unknown>): Promise<Response> =>
        fetch(`http://localhost:${server.port}/worktrees`, { method: "POST", body: JSON.stringify(body) });
      const fromJira = { issueKey: "WEB2-45" };

      const unsupported = await create({ branch: "plain", fromJira });
      expect(unsupported.status).toBe(503);
      expect(await unsupported.json()).toEqual({
        error: "Creating a worktree from a Jira ticket is not supported yet",
      });

      const conflicting = await create({ fromJira, fromLinear: { issueId: "ENG-123" } });
      expect(conflicting.status).toBe(400);
      expect(await conflicting.json()).toEqual({
        error: "Invalid request body: fromJira: Cannot be combined with fromLinear",
      });
      expect(createWorktrees).not.toHaveBeenCalled();

      expect((await create({ branch: "plain" })).status).toBe(201);
      expect(createWorktrees).toHaveBeenCalledTimes(1);
    } finally {
      await server.stop(true);
    }
  });

  it("serves the ACP chat routes only for worktrees in chat mode (host claude/codex)", async () => {
    const { runtime, routes } = await makeApp();
    runtime.projectRuntime.upsertWorktree({
      worktreeId: "wt-chat",
      branch: "feat",
      path: "/tmp/wt-chat",
      profile: "default",
      agentName: "claude",
      agentMode: "chat",
    });
    runtime.projectRuntime.upsertWorktree({
      worktreeId: "wt-terminal",
      branch: "term",
      path: "/tmp/wt-terminal",
      profile: "default",
      agentName: "claude",
      agentMode: "terminal",
    });
    runtime.projectRuntime.upsertWorktree({
      worktreeId: "wt-custom",
      branch: "custom",
      path: "/tmp/wt-custom",
      profile: "default",
      agentName: "mine",
      agentMode: "chat",
    });
    const server = Bun.serve<WsData>({ port: 0, routes, fetch: () => new Response("not found", { status: 404 }) });
    try {
      const cancel = (id: string): Promise<Response> =>
        fetch(`http://localhost:${server.port}/agents/worktrees/${id}/chat/cancel`, { method: "POST" });
      const chat = await cancel("wt-chat");
      expect(chat.status).toBe(200);
      expect(await chat.json()).toEqual({ cancelled: false });
      expect((await cancel("wt-terminal")).status).toBe(409);
      expect((await cancel("wt-custom")).status).toBe(409);
    } finally {
      await server.stop(true);
    }
  });

  it("exposes the agent mode only for worktrees that can chat over ACP, null otherwise", async () => {
    const { runtime } = await makeApp();
    const upsert = (worktreeId: string, agentName: string, agentMode: "chat" | "terminal"): void => {
      runtime.projectRuntime.upsertWorktree({
        worktreeId,
        branch: worktreeId,
        path: `/tmp/${worktreeId}`,
        profile: "default",
        agentName,
        agentMode,
      });
    };
    upsert("chat", "claude", "chat");
    upsert("terminal", "codex", "terminal");
    upsert("custom", "mine", "chat");
    const ctx = {
      projectRuntime: runtime.projectRuntime,
      customAgents: runtime.customAgents,
      config: runtime.config,
      acpSessions: { activity: () => ({ running: true, waiting: true }) },
    };
    const modeOf = (id: string) => resolveWorktreeAgentMode(ctx, id);

    expect(modeOf("chat")).toEqual({ agentMode: "chat", agentWaiting: true });
    expect(modeOf("terminal")).toEqual({ agentMode: "terminal", agentWaiting: false });
    expect(modeOf("custom")).toEqual({ agentMode: null, agentWaiting: false });
  });
});
