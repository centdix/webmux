import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectApiPaths, projectContract } from "@webmux/api-contract";
import { AcpAdapterRegistry } from "../adapters/acp-process";
import { loadConfig } from "../adapters/config";
import { BunPortProbe, canBind } from "../adapters/port-probe";
import { createPortRegistry } from "../adapters/port-registry";
import { createProjectApp } from "../project-app";
import { resolveWorktreeAgentMode } from "../project-context";
import { createWebmuxRuntime } from "../runtime";
import { CustomAgentsStore } from "../services/custom-agents-store";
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

    for (const path of Object.values(projectApiPaths)) {
      expect(routes[path], path).toBeDefined();
    }
    for (const { method, path } of Object.values(projectContract)) {
      const entry = routes[path];
      expect(typeof entry === "object" && typeof entry[method], `${method} ${path}`).toBe("function");
    }
  });

  it("switches new worktrees to chat by default, serving it in the config and keeping it in the local config", async () => {
    const { runtime, routes } = await makeApp();
    const server = Bun.serve<WsData>({ port: 0, routes, fetch: () => new Response("not found", { status: 404 }) });
    const base = `http://localhost:${server.port}`;
    const readMode = async (): Promise<unknown> =>
      ((await (await fetch(`${base}${projectApiPaths.fetchConfig}`)).json()) as { defaultAgentMode: unknown })
        .defaultAgentMode;
    try {
      expect(await readMode()).toBe("terminal");

      const response = await fetch(`${base}${projectApiPaths.setChatByDefault}`, {
        method: "PUT",
        body: JSON.stringify({ enabled: true }),
      });

      expect(await response.json()).toEqual({ ok: true, enabled: true });
      expect(await readMode()).toBe("chat");
      expect(runtime.config.workspace.defaultAgentMode).toBe("chat");
      expect(loadConfig(runtime.projectDir).workspace.defaultAgentMode).toBe("chat");
    } finally {
      await server.stop(true);
    }
  });

  it("registers a port for a worktree still being created, so a postCreate hook can", async () => {
    const { runtime, routes } = await makeApp();
    runtime.worktreeCreationTracker.set({
      worktreeId: "wt-new",
      profile: "default",
      agent: "claude",
      phase: "naming_branch",
      source: "ui",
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
    upsert("oneshot", "claude", "terminal");
    runtime.projectRuntime.setOneshot("oneshot", { autoCloseOnDone: true }, null);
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
    expect(modeOf("oneshot")).toEqual({ agentMode: null, agentWaiting: false });
  });
});
