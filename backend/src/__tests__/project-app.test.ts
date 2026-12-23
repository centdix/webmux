import { afterAll, describe, expect, it, type Mock, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppConfigSchema, projectApiPaths, projectContract, type AppConfig } from "@webmux/api-contract";
import { AcliJiraClient } from "../adapters/acli";
import { AcpAdapterRegistry } from "../adapters/acp-process";
import { BunPortProbe, canBind } from "../adapters/port-probe";
import { createPortRegistry } from "../adapters/port-registry";
import type { ProjectRoutes } from "../api-route";
import type { CustomAgents } from "../domain/config";
import { createProjectApp } from "../project-app";
import { resolveWorktreeAgentMode } from "../project-context";
import { createWebmuxRuntime, type WebmuxRuntime } from "../runtime";
import { createAgentConfigChoices } from "../services/acp-worktree-target";
import * as ciLogsService from "../services/ci-logs-service";
import { CustomAgentsStore } from "../services/custom-agents-store";
import { GlobalSettingsStore } from "../services/global-settings-store";
import { DashboardActivityTracker } from "../services/dashboard-activity";
import { JiraService } from "../services/jira-service";
import { PortRegistrationService } from "../services/port-registration-service";
import type { WsData } from "../sockets/protocol";
import { createFakeAcliRunner, FAKE_JIRA_SITE } from "./fake-acli";

describe("createProjectApp", () => {
  const dirs: string[] = [];

  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeApp({ jira = false, agents = {} }: { jira?: boolean; agents?: CustomAgents } = {}) {
    const projectDir = await mkdtemp(join(tmpdir(), "webmux-project-app-"));
    dirs.push(projectDir);
    if (jira) await Bun.write(join(projectDir, ".webmux.yaml"), "integrations:\n  jira:\n    enabled: true\n");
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

    const acli = createFakeAcliRunner();
    const { routes } = createProjectApp(runtime, "test", {
      requestedPort: 0,
      portRegistrationService,
      dashboardActivity: new DashboardActivityTracker(),
      linearClaimedIssues: new Map(),
      jira: new JiraService(new AcliJiraClient(acli.run)),
      sessionSnapshots: { register: () => () => {} },
      acpAdapters: new AcpAdapterRegistry(join(projectDir, "acp-adapters.json")),
      agentConfigChoices: createAgentConfigChoices(join(projectDir, "acp")),
    });
    return { runtime, routes, acli };
  }

  async function serve(routes: ProjectRoutes, use: (url: string) => Promise<void>): Promise<void> {
    const server = Bun.serve<WsData>({ port: 0, routes, fetch: () => new Response("not found", { status: 404 }) });
    try {
      await use(`http://localhost:${server.port}`);
    } finally {
      await server.stop(true);
    }
  }

  function create(url: string, body: Record<string, unknown>): Promise<Response> {
    return fetch(`${url}/worktrees`, { method: "POST", body: JSON.stringify(body) });
  }

  function mockCreateWorktrees(runtime: WebmuxRuntime): Mock<WebmuxRuntime["lifecycleService"]["createWorktrees"]> {
    return spyOn(runtime.lifecycleService, "createWorktrees").mockResolvedValue({
      worktrees: [{ worktreeId: "wt-new", branch: "plain" }],
    });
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
    const { runtime, routes } = await makeApp({ agents: { mine: { label: "Mine", startCommand: "my-agent" } } });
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

  it("reads a CI log from the project's repo or the linked repo asked for", async () => {
    const { runtime, routes } = await makeApp();
    runtime.config.integrations.github.linkedRepos.push({ repo: "org/api", alias: "api" });
    const fetchJobLog = spyOn(ciLogsService, "fetchJobLog").mockResolvedValue({ ok: true, data: "boom" });
    try {
      await serve(routes, async (url) => {
        expect(await (await fetch(`${url}/ci-logs/7`)).json()).toEqual({ logs: "boom" });
        expect(fetchJobLog).toHaveBeenLastCalledWith(7, undefined, runtime.projectDir);

        await fetch(`${url}/ci-logs/7?repo=api`);
        expect(fetchJobLog).toHaveBeenLastCalledWith(7, "org/api", runtime.projectDir);

        await fetch(`${url}/ci-logs/7?repo=org/other`);
        expect(fetchJobLog).toHaveBeenLastCalledWith(7, "org/other", runtime.projectDir);

        expect((await fetch(`${url}/ci-logs/7?repo=unknown`)).status).toBe(404);
        expect(fetchJobLog).toHaveBeenCalledTimes(3);
      });
    } finally {
      fetchJobLog.mockRestore();
    }
  });

  it("lists the assigned Jira tickets, says what setup is missing, and passes Jira failures on", async () => {
    const { routes, acli } = await makeApp({ jira: true });
    await serve(routes, async (url) => {
      const list = async (): Promise<unknown> => {
        const response = await fetch(`${url}/jira/issues`);
        return [response.status, await response.json()];
      };
      expect(await list()).toMatchObject([
        200,
        { availability: "ready", issues: [{ key: "ENG-123" }, { key: "WEB2-45" }, { key: "WEB2-7" }] },
      ]);
      acli.state = "signed-out";
      expect(await list()).toEqual([200, { availability: "unauthenticated", issues: [] }]);
      acli.state = "failing";
      expect(await list()).toEqual([502, { error: "Jira search failed: failed to search work items" }]);
    });
  });

  it("creates a worktree from a Jira ticket, keeping the options of the request", async () => {
    const { runtime, routes } = await makeApp({ jira: true });
    const createWorktrees = mockCreateWorktrees(runtime);
    await serve(routes, async (url) => {
      expect((await create(url, { fromJira: { issueKey: "WEB2-45" }, prompt: "Start with the tests" })).status).toBe(
        201,
      );
      const link = `https://${FAKE_JIRA_SITE}/browse/WEB2-45`;
      expect(createWorktrees.mock.calls[0]?.[0]).toMatchObject({
        branch: "WEB2-45-resume-upload-500-on-files-10-mb",
        prompt: `This worktree is for Jira ticket **WEB2-45** — ${link}\n\n## Ticket: Résumé upload: 500 on files > 10 MB?\n\n---\n\nStart with the tests`,
        jiraIssue: { key: "WEB2-45", url: link },
      });

      const options = { mode: "existing", branch: "fix/upload", profile: "default", agents: ["codex"] };
      expect((await create(url, { fromJira: { issueKey: "WEB2-45" }, ...options })).status).toBe(201);
      expect(createWorktrees.mock.calls[1]?.[0]).toMatchObject({ ...options, jiraIssue: { key: "WEB2-45" } });
    });
  });

  it("creates no worktree from a Jira ticket it cannot read, or from two tickets at once", async () => {
    const { runtime, routes, acli } = await makeApp({ jira: true });
    const createWorktrees = mockCreateWorktrees(runtime);
    await serve(routes, async (url) => {
      const refusal = async (body: Record<string, unknown>): Promise<unknown> => {
        const response = await create(url, body);
        return [response.status, ((await response.json()) as { error: string }).error];
      };
      const fromJira = { issueKey: "ENG-999" };

      const lookupFailure = [502, "Couldn't load this Jira ticket. Check the key and your access, then try again."];
      expect(await refusal({ branch: "plain", fromJira })).toEqual(lookupFailure);
      acli.state = "failing";
      expect(await refusal({ fromJira })).toEqual(lookupFailure);
      acli.state = "signed-out";
      expect(await refusal({ fromJira })).toEqual([503, expect.stringContaining("acli jira auth login --web")]);
      expect(await refusal({ fromJira, fromLinear: { issueId: "ENG-123" } })).toEqual([
        400,
        "Invalid request body: fromJira: Cannot be combined with fromLinear",
      ]);
      expect(createWorktrees).not.toHaveBeenCalled();
    });
  });

  it("never calls Jira for a project that has it disabled", async () => {
    const { runtime, routes, acli } = await makeApp();
    const createWorktrees = mockCreateWorktrees(runtime);
    await serve(routes, async (url) => {
      expect(await (await fetch(`${url}/jira/issues`)).json()).toEqual({ availability: "disabled", issues: [] });
      const refused = await create(url, { fromJira: { issueKey: "ENG-123" } });
      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual({ error: expect.stringContaining("integrations.jira.enabled") });
      expect(createWorktrees).not.toHaveBeenCalled();

      expect((await create(url, { branch: "plain" })).status).toBe(201);
      expect((await fetch(`${url}/worktrees`)).status).toBe(200);
      expect(acli.calls).toEqual([]);
    });
  });

  it("links worktrees to their Jira tickets in the snapshot, without the ticket's text", async () => {
    const { runtime, routes, acli } = await makeApp({ jira: true });
    spyOn(runtime.reconciliationService, "reconcile").mockResolvedValue();
    const url = (key: string): string => `https://${FAKE_JIRA_SITE}/browse/${key}`;
    const upsert = (branch: string, key?: string): void => {
      const jiraIssue = key ? { key, url: url(key) } : null;
      runtime.projectRuntime.upsertWorktree({
        worktreeId: branch,
        managed: true,
        branch,
        path: `/tmp/${branch}`,
        jiraIssue,
      });
    };
    upsert("feature/eng-123-fix");
    upsert("my-own-name", "WEB2-45");
    upsert("not-assigned", "ENG-1234");
    upsert("eng-1234-logout");

    await serve(routes, async (base) => {
      const linked = async (): Promise<Record<string, unknown>> => {
        const { worktrees } = (await (await fetch(`${base}/worktrees`)).json()) as {
          worktrees: { branch: string; jiraIssue: unknown }[];
        };
        return Object.fromEntries(worktrees.map((worktree) => [worktree.branch, worktree.jiraIssue]));
      };
      // The first snapshot does not wait for Jira.
      expect(await linked()).toEqual({
        "feature/eng-123-fix": null,
        "my-own-name": { key: "WEB2-45", url: url("WEB2-45"), status: null },
        "not-assigned": { key: "ENG-1234", url: url("ENG-1234"), status: null },
        "eng-1234-logout": null,
      });
      expect(await linked()).toEqual({
        "feature/eng-123-fix": {
          key: "ENG-123",
          url: url("ENG-123"),
          status: { name: "In Progress", category: "indeterminate" },
        },
        "my-own-name": { key: "WEB2-45", url: url("WEB2-45"), status: { name: "To Do", category: "new" } },
        "not-assigned": { key: "ENG-1234", url: url("ENG-1234"), status: null },
        "eng-1234-logout": null,
      });
      // One account check and one search, whatever the number of worktrees and snapshots.
      expect(acli.calls).toHaveLength(2);
    });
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
