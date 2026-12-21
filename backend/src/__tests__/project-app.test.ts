import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppConfigSchema, projectApiPaths, projectContract, type AppConfig } from "@webmux/api-contract";
import { AcpAdapterRegistry } from "../adapters/acp-process";
import { BunPortProbe, canBind } from "../adapters/port-probe";
import { createPortRegistry } from "../adapters/port-registry";
import type { CustomAgents } from "../domain/config";
import { createProjectApp } from "../project-app";
import { resolveWorktreeAgentMode } from "../project-context";
import { createWebmuxRuntime } from "../runtime";
import { createAgentConfigChoices } from "../services/acp-worktree-target";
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

  async function makeApp(agents: CustomAgents = {}) {
    const projectDir = await mkdtemp(join(tmpdir(), "webmux-project-app-"));
    dirs.push(projectDir);
    Bun.spawnSync(["git", "init", "-q"], { cwd: projectDir });
    const customAgents = new CustomAgentsStore({
      path: join(projectDir, "agents.yaml"),
      agents,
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
      sessionSnapshots: { register: () => () => {} },
      acpAdapters: new AcpAdapterRegistry(join(projectDir, "acp-adapters.json")),
      agentConfigChoices: createAgentConfigChoices(join(projectDir, "acp")),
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

  it("sets and resets the local default agent without modifying shared or unrelated local settings", async () => {
    const { runtime, routes } = await makeApp({ mine: { label: "Mine", startCommand: "my-agent" } });
    const sharedPath = join(runtime.projectDir, ".webmux.yaml");
    const localPath = join(runtime.projectDir, ".webmux.local.yaml");
    const sharedYaml = "workspace:\n  defaultAgent: codex\n";
    await Bun.write(sharedPath, sharedYaml);
    await Bun.write(localPath, "workspace:\n  ide: vscode\nintegrations:\n  linear:\n    enabled: false\n");

    const server = Bun.serve<WsData>({ port: 0, routes, fetch: () => new Response("not found", { status: 404 }) });
    try {
      const url = `http://localhost:${server.port}`;
      const update = (agent: string | null): Promise<Response> =>
        fetch(`${url}${projectApiPaths.updateDefaultAgent}`, { method: "PUT", body: JSON.stringify({ agent }) });
      const getConfig = async (): Promise<AppConfig> => {
        const response = await fetch(`${url}${projectApiPaths.fetchConfig}`);
        return AppConfigSchema.parse(await response.json());
      };

      expect(await getConfig()).toMatchObject({ defaultAgentId: "codex", localDefaultAgentId: null });
      const set = await update("mine");
      expect(set.status).toBe(200);
      expect(AppConfigSchema.parse(await set.json())).toMatchObject({
        defaultAgentId: "mine",
        localDefaultAgentId: "mine",
      });
      expect((await update("unknown")).status).toBe(400);
      expect(await getConfig()).toMatchObject({ defaultAgentId: "mine", localDefaultAgentId: "mine" });

      const reset = await update(null);
      expect(reset.status).toBe(200);
      expect(AppConfigSchema.parse(await reset.json())).toMatchObject({
        defaultAgentId: "codex",
        localDefaultAgentId: null,
      });
      expect(Bun.YAML.parse(await Bun.file(localPath).text())).toEqual({
        workspace: { ide: "vscode" },
        integrations: { linear: { enabled: false } },
      });
      expect(await Bun.file(sharedPath).text()).toBe(sharedYaml);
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
      managed: true,
      branch: "feat",
      path: "/tmp/wt-chat",
      profile: "default",
      agentName: "claude",
      agentMode: "chat",
    });
    runtime.projectRuntime.upsertWorktree({
      worktreeId: "wt-terminal",
      managed: true,
      branch: "term",
      path: "/tmp/wt-terminal",
      profile: "default",
      agentName: "claude",
      agentMode: "terminal",
    });
    runtime.projectRuntime.upsertWorktree({
      worktreeId: "wt-custom",
      managed: true,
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
        managed: true,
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
