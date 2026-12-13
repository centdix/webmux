import { afterAll, describe, expect, it } from "bun:test";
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
import { DashboardActivityTracker } from "../services/dashboard-activity";
import { PortRegistrationService } from "../services/port-registration-service";
import type { WsData } from "../sockets/protocol";

describe("createProjectApp", () => {
  const dirs: string[] = [];

  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeApp(options: { acp?: boolean } = {}) {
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
      acpAdapters: options.acp ? new AcpAdapterRegistry(join(projectDir, "acp-adapters.json")) : null,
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

  it("serves the ACP chat routes only for worktrees in chat mode (WEBMUX_ACP on, host claude/codex)", async () => {
    for (const acp of [false, true]) {
      const { runtime, routes } = await makeApp({ acp });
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
        worktreeId: "wt-pi",
        branch: "pi",
        path: "/tmp/wt-pi",
        profile: "default",
        agentName: "pi",
        agentMode: "chat",
      });
      const server = Bun.serve<WsData>({ port: 0, routes, fetch: () => new Response("not found", { status: 404 }) });
      try {
        const cancel = (id: string): Promise<Response> =>
          fetch(`http://localhost:${server.port}/agents/worktrees/${id}/chat/cancel`, { method: "POST" });
        const chat = await cancel("wt-chat");
        expect(chat.status).toBe(acp ? 200 : 409);
        if (acp) expect(await chat.json()).toEqual({ cancelled: false });
        expect((await cancel("wt-terminal")).status).toBe(409);
        expect((await cancel("wt-pi")).status).toBe(409);
      } finally {
        await server.stop(true);
      }
    }
  });

  it("exposes the agent mode only for worktrees that can chat over ACP, null otherwise", async () => {
    for (const acp of [false, true]) {
      const { runtime } = await makeApp({ acp });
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
      upsert("pi", "pi", "chat");
      upsert("oneshot", "claude", "terminal");
      runtime.projectRuntime.setOneshot("oneshot", { autoCloseOnDone: true }, null);
      const ctx = {
        projectRuntime: runtime.projectRuntime,
        customAgents: runtime.customAgents,
        config: runtime.config,
        acpAdapters: acp ? new AcpAdapterRegistry(join(tmpdir(), "unused-acp.json")) : null,
        acpSessions: { activity: () => ({ running: true, waiting: true }) },
      };
      const modeOf = (id: string) => resolveWorktreeAgentMode(ctx, id);

      expect(modeOf("chat")).toEqual(
        acp ? { agentMode: "chat", agentWaiting: true } : { agentMode: null, agentWaiting: false },
      );
      expect(modeOf("terminal")).toEqual({ agentMode: acp ? "terminal" : null, agentWaiting: false });
      expect(modeOf("pi")).toEqual({ agentMode: null, agentWaiting: false });
      expect(modeOf("oneshot")).toEqual({ agentMode: null, agentWaiting: false });
    }
  });
});
