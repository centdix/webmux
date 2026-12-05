import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectApiPaths, projectContract } from "@webmux/api-contract";
import { BunPortProbe, canBind } from "../adapters/port-probe";
import { createPortRegistry } from "../adapters/port-registry";
import { createProjectApp } from "../project-app";
import { createWebmuxRuntime } from "../runtime";
import { CustomAgentsStore } from "../services/custom-agents-store";
import { DashboardActivityTracker } from "../services/dashboard-activity";
import { PortRegistrationService } from "../services/port-registration-service";

describe("createProjectApp", () => {
  const dirs: string[] = [];

  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("mounts a handler for every project API path, with the contract's method", async () => {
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
      sessionSnapshots: { register: () => () => {} },
    });

    for (const path of Object.values(projectApiPaths)) {
      expect(routes[path], path).toBeDefined();
    }
    for (const { method, path } of Object.values(projectContract)) {
      const entry = routes[path];
      expect(typeof entry === "object" && typeof entry[method], `${method} ${path}`).toBe("function");
    }
  });
});
