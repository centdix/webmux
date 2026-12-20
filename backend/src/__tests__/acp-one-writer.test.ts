import { afterAll, describe, expect, it, mock } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectApiPaths } from "@webmux/api-contract";
import type { WsData } from "../sockets/protocol";

// The runtime-event route checks the control token under $HOME: stand in for it rather than read the real one.
mock.module("../adapters/control-token", () => ({
  loadControlToken: async () => "test-token",
  hasValidControlToken: async (req: Request) => req.headers.get("Authorization") === "Bearer test-token",
}));

const { AcpAdapterRegistry } = await import("../adapters/acp-process");
const { writeWorktreeMeta } = await import("../adapters/fs");
const { BunGitGateway } = await import("../adapters/git");
const { BunPortProbe, canBind } = await import("../adapters/port-probe");
const { createPortRegistry } = await import("../adapters/port-registry");
const { createProjectApp } = await import("../project-app");
const { createWebmuxRuntime } = await import("../runtime");
const { CustomAgentsStore } = await import("../services/custom-agents-store");
const { GlobalSettingsStore } = await import("../services/global-settings-store");
const { DashboardActivityTracker } = await import("../services/dashboard-activity");
const { PortRegistrationService } = await import("../services/port-registration-service");

/** One writer per session (D10): a worktree in chat mode takes its status only from its ACP session and is
 *  driven only through the /chat routes. */
describe("a worktree in chat mode has one writer", () => {
  const dirs: string[] = [];

  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function serve() {
    const projectDir = await mkdtemp(join(tmpdir(), "webmux-one-writer-"));
    dirs.push(projectDir);
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: projectDir, stderr: "ignore" });
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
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
      customAgents: new CustomAgentsStore({
        path: join(projectDir, "agents.yaml"),
        agents: {},
        read: () => ({}),
        write: async () => ({}),
      }),
    });
    const { routes } = createProjectApp(runtime, "test", {
      requestedPort: 0,
      portRegistrationService,
      dashboardActivity: new DashboardActivityTracker(),
      linearClaimedIssues: new Map(),
      acpAdapters: new AcpAdapterRegistry(join(projectDir, "acp-adapters.json")),
    });
    // Real worktrees with their meta: the routes reconcile the runtime with git first.
    for (const agentMode of ["chat", "terminal"] as const) {
      const path = join(projectDir, "__worktrees", agentMode);
      git("worktree", "add", "-q", "-b", agentMode, path);
      await writeWorktreeMeta(await new BunGitGateway().resolveWorktreeGitDir(path), {
        schemaVersion: 1,
        worktreeId: `wt-${agentMode}`,
        branch: agentMode,
        createdAt: "2026-12-01T00:00:00.000Z",
        profile: "default",
        agent: "claude",
        runtime: "host",
        startupEnvValues: {},
        agentMode,
      });
    }
    await runtime.reconciliationService.reconcile(projectDir, { force: true });
    const server = Bun.serve<WsData>({ port: 0, routes, fetch: () => new Response("not found", { status: 404 }) });
    return { runtime, server, url: (path: string) => `http://localhost:${server.port}${path}` };
  }

  it("ignores the hook events of a chat worktree, and applies those of a terminal one", async () => {
    const { runtime, server, url } = await serve();
    try {
      const post = (worktreeId: string) =>
        fetch(url(projectApiPaths.postRuntimeEvent), {
          method: "POST",
          headers: { Authorization: "Bearer test-token" },
          body: JSON.stringify({ worktreeId, type: "agent_status_changed", lifecycle: "running" }),
        }).then((res) => res.json());

      expect(await post("wt-chat")).toEqual({ ok: true, ignored: true });
      expect(runtime.projectRuntime.getWorktree("wt-chat")?.agent.lifecycle).not.toBe("running");
      expect(await post("wt-terminal")).toMatchObject({ ok: true });
      expect(runtime.projectRuntime.getWorktree("wt-terminal")?.agent.lifecycle).toBe("running");
    } finally {
      await server.stop(true);
    }
  });

  it("refuses the old chat routes for a chat worktree", async () => {
    const { server, url } = await serve();
    try {
      const attach = (id: string) => fetch(url(`/agents/worktrees/${id}/attach`), { method: "POST" });
      const send = await fetch(url("/agents/worktrees/wt-chat/messages"), {
        method: "POST",
        body: JSON.stringify({ text: "hi" }),
      });

      const refused = await attach("wt-chat");
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: "This worktree chats over ACP: use the /chat routes" });
      expect(send.status).toBe(409);
    } finally {
      await server.stop(true);
    }
  });

  it("serves the queued-message routes of a chat worktree, and refuses them for a terminal one", async () => {
    const { server, url } = await serve();
    try {
      const queued = (id: string, suffix = "") => url(`/agents/worktrees/${id}/chat/queue/q-1${suffix}`);
      const edit = await fetch(queued("wt-chat"), { method: "PATCH", body: JSON.stringify({ text: "x" }) });
      expect(edit.status).toBe(404);
      expect(await edit.json()).toEqual({ error: "No queued message: q-1" });
      expect((await fetch(queued("wt-chat"), { method: "PATCH", body: JSON.stringify({ text: " " }) })).status).toBe(
        400,
      );
      expect((await fetch(queued("wt-chat"), { method: "DELETE" })).status).toBe(404);
      expect((await fetch(queued("wt-chat", "/send"), { method: "POST" })).status).toBe(404);
      expect((await fetch(queued("wt-terminal"), { method: "DELETE" })).status).toBe(409);
    } finally {
      await server.stop(true);
    }
  });
});
