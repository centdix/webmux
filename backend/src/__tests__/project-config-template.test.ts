import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../adapters/config";
import { buildStarterTemplate, detectProjectConfigContext } from "../services/project-config-template";

describe("detectProjectConfigContext", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("detects the basic starter-template metadata", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-init-helpers-"));
    tempDirs.push(dir);

    Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });
    await Bun.write(join(dir, "bun.lock"), "");
    await Bun.write(
      join(dir, "package.json"),
      JSON.stringify({
        name: "example-project",
      }),
    );

    const context = detectProjectConfigContext(dir, "claude");

    expect(context.projectName).toBe("example-project");
    expect(context.packageManager).toBe("bun");
    expect(context.mainBranch).toBe("main");
    expect(context.defaultAgent).toBe("claude");
  });
});

describe("buildStarterTemplate", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("uses the detected package manager in the commented command example", () => {
    const template = buildStarterTemplate({
      projectName: "example",
      mainBranch: "main",
      defaultAgent: "codex",
      packageManager: "bun",
    });

    expect(template).toContain("defaultAgent: codex");
    expect(template).toContain("mainBranch: main");
    expect(template).toContain("#   command: PORT=$(webmux port get app) bun run dev");
  });

  it("defaults worktrees to opencode while keeping a supported auto_name provider", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-starter-template-opencode-"));
    tempDirs.push(dir);

    const template = buildStarterTemplate({
      projectName: "example",
      mainBranch: "main",
      defaultAgent: "opencode",
      packageManager: "bun",
    });

    expect(template).toContain("defaultAgent: opencode");
    // Branch auto-naming has no opencode backend, so the example must not suggest one.
    expect(template).toContain("#   provider: claude");
    expect(template).not.toContain("#   provider: opencode");

    await Bun.write(join(dir, ".webmux.yaml"), template);
    expect(loadConfig(dir, { resolvedRoot: true }).workspace.defaultAgent).toBe("opencode");
  });

  it("includes commented examples for the full config surface and still loads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-starter-template-"));
    tempDirs.push(dir);

    const template = buildStarterTemplate({
      projectName: "example",
      mainBranch: "main",
      defaultAgent: "codex",
      packageManager: "bun",
    });

    expect(template).toContain("# autoPull:");
    expect(template).toContain("# Git branch new worktrees start from.");
    expect(template).toContain("# Panes define the tmux layout created for each worktree session.");
    expect(template).toContain("# systemPrompt: >");
    expect(template).toContain("# yolo: true");
    expect(template).toContain("#   sizePct: 50");
    expect(template).toContain("#   cwd: repo");
    expect(template).toContain("# sandbox:");
    expect(template).toContain("#   # image: ghcr.io/your-org/your-image:latest");
    expect(template).toContain("#   mounts:");
    expect(template).toContain("# Integrations connect webmux to external systems.");
    expect(template).toContain("#   dir: ../your-repo");
    expect(template).toContain("# autoRemoveOnMerge: true");
    expect(template).toContain("# autoCreateWorktrees: true");
    expect(template).not.toContain("createTicketOption");
    expect(template).toContain("# watchTeams: [ENG, OPS]");
    expect(template).toContain("# lifecycleHooks:");
    expect(template).toContain("# auto_name:");
    expect(template).toContain("# startupEnvs become runtime env vars for panes, agents, and hooks.");
    expect(template).toContain("#   provider: codex");

    await Bun.write(join(dir, ".webmux.yaml"), template);

    const config = loadConfig(dir, { resolvedRoot: true });

    expect(config.name).toBe("example");
    expect(config.workspace.mainBranch).toBe("main");
    expect(config.workspace.defaultAgent).toBe("codex");
    expect(config.profiles.default.panes).toEqual([
      {
        id: "agent",
        kind: "agent",
        focus: true,
      },
    ]);
    expect(config.integrations.github.linkedRepos).toEqual([]);
    expect(config.integrations.linear.enabled).toBe(true);
  });

  it("does not generate services or pretend startupEnvs expand ports", () => {
    const template = buildStarterTemplate({
      projectName: "example",
      mainBranch: "main",
      packageManager: "npm",
    });

    expect(template).not.toMatch(/^#?\s*services:/m);
    expect(template).not.toContain("portEnv");
    expect(template).not.toContain("urlTemplate");
    expect(template).not.toContain("${PORT}");
    expect(template).toContain("#   command: PORT=$(webmux port get app) npm run dev");
  });
});
