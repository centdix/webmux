import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandTemplate, getDefaultProfileName, loadConfig } from "../adapters/config";
import type { PaneTemplate } from "../domain/config";

describe("expandTemplate", () => {
  it("replaces known placeholders", () => {
    expect(expandTemplate("Hello ${NAME}", { NAME: "world" })).toBe("Hello world");
  });

  it("leaves unknown placeholders as empty string", () => {
    expect(expandTemplate("Hello ${MISSING}", {})).toBe("Hello ");
  });

  it("replaces multiple placeholders in one string", () => {
    expect(expandTemplate("${A}-${B}", { A: "foo", B: "bar" })).toBe("foo-bar");
  });

  it("returns the string unchanged when there are no placeholders", () => {
    expect(expandTemplate("no placeholders", {})).toBe("no placeholders");
  });
});

describe("loadConfig", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("loads the final .webmux.yaml shape into ProjectConfig", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    Bun.spawnSync(["git", "init"], { cwd: dir });

    await Bun.write(
      join(dir, ".webmux.yaml"),
      [
        "name: Example",
        "workspace:",
        "  mainBranch: trunk",
        "  worktreeRoot: worktrees",
        "  defaultAgent: codex",
        "profiles:",
        "  default:",
        "    runtime: host",
        "    yolo: true",
        "    envPassthrough: [GITHUB_TOKEN]",
        "    panes:",
        "      - id: agent",
        "        kind: agent",
        "        focus: true",
        "  sandbox:",
        "    runtime: docker",
        "    yolo: false",
        "    image: webmux-sandbox",
        "    envPassthrough: [AWS_ACCESS_KEY_ID]",
        "    panes:",
        "      - id: agent",
        "        kind: agent",
        "        focus: true",
        "startupEnvs:",
        "  FEATURE_FLAG: true",
        "lifecycleHooks:",
        "  postCreate: scripts/post-create.sh",
        "  preRemove: scripts/pre-remove.sh",
        "auto_name:",
        "  provider: claude",
        "  system_prompt: Generate a branch name",
        "integrations:",
        "  github:",
        "    linkedRepos:",
        "      - repo: acme/linked",
        "        alias: linked",
        "  linear:",
        "    enabled: false",
        "    createTicketOption: true",
        "    watchTeams: [ENG, ops]",
        "",
      ].join("\n"),
    );

    const config = loadConfig(dir);

    expect(config.name).toBe("Example");
    expect(config.workspace.mainBranch).toBe("trunk");
    expect(config.workspace.worktreeRoot).toBe("worktrees");
    expect(config.workspace.defaultAgent).toBe("codex");
    expect(config.profiles.default.runtime).toBe("host");
    expect(config.profiles.default.yolo).toBe(true);
    expect(config.profiles.default.envPassthrough).toEqual(["GITHUB_TOKEN"]);
    expect(config.profiles.sandbox?.runtime).toBe("docker");
    expect(config.profiles.sandbox?.yolo).toBeUndefined();
    expect(config.profiles.sandbox?.image).toBe("webmux-sandbox");
    expect(config.startupEnvs).toEqual({ FEATURE_FLAG: true });
    expect(config.lifecycleHooks).toEqual({
      postCreate: "scripts/post-create.sh",
      preRemove: "scripts/pre-remove.sh",
    });
    expect(config.autoName).toEqual({
      provider: "claude",
      systemPrompt: "Generate a branch name",
    });
    expect(config.integrations.github.linkedRepos).toEqual([{ repo: "acme/linked", alias: "linked" }]);
    expect(config.integrations.linear.enabled).toBe(false);
    // The removed createTicketOption key is ignored silently.
    expect(config.integrations.linear).not.toHaveProperty("createTicketOption");
    expect(config.integrations.linear.watchTeams).toEqual(["ENG", "OPS"]);
  });

  it("ignores a legacy services key and warns once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    Bun.spawnSync(["git", "init"], { cwd: dir });

    await Bun.write(
      join(dir, ".webmux.yaml"),
      ["name: Legacy", "services:", "  - name: API", "    portEnv: API_PORT", "    portStart: 4100", ""].join("\n"),
    );

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = loadConfig(dir);

      expect(config.name).toBe("Legacy");
      expect(config).not.toHaveProperty("services");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("`services` is no longer supported; use `webmux port get`");
    } finally {
      warn.mockRestore();
    }
  });

  it("uses the first configured profile when no default profile exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    Bun.spawnSync(["git", "init"], { cwd: dir });

    await Bun.write(
      join(dir, ".webmux.yaml"),
      [
        "profiles:",
        "  slim:",
        "    runtime: host",
        "    envPassthrough: []",
        "    panes:",
        "      - id: agent",
        "        kind: agent",
        "        focus: true",
        "  full:",
        "    runtime: host",
        "    envPassthrough: []",
        "    panes:",
        "      - id: agent",
        "        kind: agent",
        "        focus: true",
        "",
      ].join("\n"),
    );

    const config = loadConfig(dir);

    expect(getDefaultProfileName(config)).toBe("slim");
  });

  it("preserves command pane workingDir values from config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    Bun.spawnSync(["git", "init"], { cwd: dir });

    await Bun.write(
      join(dir, ".webmux.yaml"),
      [
        "profiles:",
        "  default:",
        "    runtime: host",
        "    envPassthrough: []",
        "    panes:",
        "      - id: app",
        "        kind: command",
        "        cwd: repo",
        "        workingDir: frontend",
        "        command: bun run dev",
        "",
      ].join("\n"),
    );

    const config = loadConfig(dir);

    expect(config.profiles.default.panes).toEqual([
      {
        id: "app",
        kind: "command",
        cwd: "repo",
        workingDir: "frontend",
        command: "bun run dev",
      },
    ]);
  });

  it("opens only the agent pane when a profile declares no panes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    const agentOnly: PaneTemplate[] = [{ id: "agent", kind: "agent", focus: true }];

    expect(loadConfig(dir, { resolvedRoot: true }).profiles.default.panes).toEqual(agentOnly);
    await Bun.write(
      join(dir, ".webmux.yaml"),
      "profiles:\n  default:\n    runtime: host\n  empty:\n    runtime: host\n    panes: []\n",
    );
    const { profiles } = loadConfig(dir, { resolvedRoot: true });
    expect(profiles.default.panes).toEqual(agentOnly);
    expect(profiles.empty.panes).toEqual(agentOnly);
  });

  it("defaults Linear ticket creation option to false", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    Bun.spawnSync(["git", "init"], { cwd: dir });

    await Bun.write(join(dir, ".webmux.yaml"), ["integrations:", "  linear:", "    enabled: true", ""].join("\n"));

    const config = loadConfig(dir);

    expect(config.integrations.linear.enabled).toBe(true);
    expect(config.integrations.linear.watchTeams).toBeUndefined();
  });

  it("keeps Jira off until the project or a local override enables it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    const jira = (enabled: unknown): string => `integrations:\n  jira:\n    enabled: ${enabled}\n`;
    const isEnabled = (): boolean => loadConfig(dir, { resolvedRoot: true }).integrations.jira.enabled;

    expect(isEnabled()).toBe(false);
    await Bun.write(join(dir, ".webmux.yaml"), jira("maybe"));
    expect(isEnabled()).toBe(false);
    await Bun.write(join(dir, ".webmux.yaml"), jira(true));
    expect(isEnabled()).toBe(true);
    await Bun.write(join(dir, ".webmux.local.yaml"), jira(false));
    expect(isEnabled()).toBe(false);
    await Bun.write(join(dir, ".webmux.yaml"), jira(false));
    await Bun.write(join(dir, ".webmux.local.yaml"), jira(true));
    expect(isEnabled()).toBe(true);
  });

  it("adds local profiles and appends local lifecycle hooks after project hooks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    Bun.spawnSync(["git", "init"], { cwd: dir });

    await Bun.write(
      join(dir, ".webmux.yaml"),
      [
        "profiles:",
        "  default:",
        "    runtime: host",
        "    envPassthrough: []",
        "    panes:",
        "      - id: agent",
        "        kind: agent",
        "        focus: true",
        "  shared:",
        "    runtime: host",
        "    envPassthrough: [GITHUB_TOKEN]",
        "    panes:",
        "      - id: agent",
        "        kind: agent",
        "        focus: true",
        "lifecycleHooks:",
        "  postCreate: scripts/project-post-create.sh",
        "  preRemove: scripts/project-pre-remove.sh",
        "",
      ].join("\n"),
    );

    await Bun.write(
      join(dir, ".webmux.local.yaml"),
      [
        "profiles:",
        "  shared:",
        "    runtime: docker",
        "    image: local-sandbox",
        "    envPassthrough: [AWS_ACCESS_KEY_ID]",
        "    panes:",
        "      - id: agent",
        "        kind: agent",
        "        focus: true",
        "  local:",
        "    runtime: host",
        "    envPassthrough: []",
        "    panes:",
        "      - id: local-agent",
        "        kind: agent",
        "        focus: true",
        "lifecycleHooks:",
        "  postCreate: scripts/local-post-create.sh",
        "  preRemove: scripts/local-pre-remove.sh",
        "",
      ].join("\n"),
    );

    const config = loadConfig(dir);

    expect(Object.keys(config.profiles).sort()).toEqual(["default", "local", "shared"]);
    expect(config.profiles.default.runtime).toBe("host");
    expect(config.profiles.shared.runtime).toBe("docker");
    expect(config.profiles.shared.image).toBe("local-sandbox");
    expect(config.profiles.shared.envPassthrough).toEqual(["AWS_ACCESS_KEY_ID"]);
    expect(config.profiles.local.panes).toEqual([{ id: "local-agent", kind: "agent", focus: true }]);
    expect(config.lifecycleHooks).toEqual({
      postCreate: ["set -e", "scripts/project-post-create.sh", "scripts/local-post-create.sh"].join("\n"),
      preRemove: ["set -e", "scripts/project-pre-remove.sh", "scripts/local-pre-remove.sh"].join("\n"),
    });
  });

  it("loads local profiles without a project config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    Bun.spawnSync(["git", "init"], { cwd: dir });

    await Bun.write(
      join(dir, ".webmux.local.yaml"),
      [
        "profiles:",
        "  local:",
        "    runtime: docker",
        "    image: local-image",
        "    envPassthrough: [OPENAI_API_KEY]",
        "    panes:",
        "      - id: local-agent",
        "        kind: agent",
        "        focus: true",
        "",
      ].join("\n"),
    );

    const config = loadConfig(dir);

    expect(config.name).toBe("Webmux");
    expect(Object.keys(config.profiles).sort()).toEqual(["default", "local"]);
    expect(config.profiles.local.runtime).toBe("docker");
    expect(config.profiles.local.image).toBe("local-image");
    expect(config.profiles.local.envPassthrough).toEqual(["OPENAI_API_KEY"]);
    expect(config.lifecycleHooks).toEqual({});

    config.profiles.default.envPassthrough.push("MUTATED");
    expect(loadConfig(dir).profiles.default.envPassthrough).toEqual([]);
  });

  it("no longer reads custom agents from project or local yaml", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    Bun.spawnSync(["git", "init"], { cwd: dir });
    const agentsYaml = [
      "agents:",
      "  gemini:",
      "    label: Gemini CLI",
      '    startCommand: gemini --prompt "${PROMPT}"',
      "",
    ].join("\n");
    await Bun.write(join(dir, ".webmux.yaml"), agentsYaml);
    await Bun.write(join(dir, ".webmux.local.yaml"), agentsYaml);

    expect(loadConfig(dir)).not.toHaveProperty("agents");
  });

  it("overrides worktreeRoot from local yaml", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    Bun.spawnSync(["git", "init"], { cwd: dir });

    await Bun.write(join(dir, ".webmux.yaml"), ["workspace:", "  worktreeRoot: ../worktrees", ""].join("\n"));

    await Bun.write(
      join(dir, ".webmux.local.yaml"),
      ["workspace:", "  worktreeRoot: /tmp/my-worktrees", ""].join("\n"),
    );

    const config = loadConfig(dir);

    expect(config.workspace.worktreeRoot).toBe("/tmp/my-worktrees");
    expect(config.workspace.mainBranch).toBe("main");
  });

  it("overrides auto_name from local yaml", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    Bun.spawnSync(["git", "init"], { cwd: dir });

    await Bun.write(join(dir, ".webmux.yaml"), ["auto_name:", "  provider: claude", ""].join("\n"));

    await Bun.write(
      join(dir, ".webmux.local.yaml"),
      ["auto_name:", "  provider: codex", "  model: gpt-5", ""].join("\n"),
    );

    expect(loadConfig(dir).autoName).toEqual({ provider: "codex", model: "gpt-5" });
  });

  it("enables auto_name from local yaml alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    Bun.spawnSync(["git", "init"], { cwd: dir });

    await Bun.write(join(dir, ".webmux.local.yaml"), ["auto_name:", "  provider: claude", ""].join("\n"));

    expect(loadConfig(dir).autoName).toEqual({ provider: "claude" });
  });

  it("merges hook-only local overlays and fails fast before running the local hook", async () => {
    const dir = await mkdtemp(join(tmpdir(), "webmux-config-"));
    tempDirs.push(dir);
    Bun.spawnSync(["git", "init"], { cwd: dir });

    await Bun.write(
      join(dir, ".webmux.yaml"),
      [
        "lifecycleHooks:",
        "  postCreate: |",
        "    printf 'project-start\\n' >> trace.log",
        "    false",
        "    printf 'project-after-fail\\n' >> trace.log",
        "",
      ].join("\n"),
    );

    await Bun.write(
      join(dir, ".webmux.local.yaml"),
      ["lifecycleHooks:", "  postCreate: |", "    printf 'local-ran\\n' >> trace.log", ""].join("\n"),
    );

    const config = loadConfig(dir);
    const command = config.lifecycleHooks.postCreate;

    expect(Object.keys(config.profiles)).toEqual(["default"]);
    expect(command).toBe(
      [
        "set -e",
        "printf 'project-start\\n' >> trace.log\nfalse\nprintf 'project-after-fail\\n' >> trace.log",
        "printf 'local-ran\\n' >> trace.log",
      ].join("\n"),
    );

    const result = Bun.spawnSync(["bash", "-c", command ?? ""], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(result.exitCode).toBe(1);
    expect(await Bun.file(join(dir, "trace.log")).text()).toBe("project-start\n");
  });
});
