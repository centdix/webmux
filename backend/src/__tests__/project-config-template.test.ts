import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, parseProjectConfig } from "../adapters/config";
import {
  buildStarterTemplate,
  detectDefaultAgent,
  detectProjectConfigContext,
  writeDefaultProjectConfig,
} from "../services/project-config-template";

const COMMENTED_KEY = /^(\s*)# (\s*)(# \s*)*((- )?[A-Za-z_][\w]*:( |$)|- )/;
const BLOCK_SCALAR = /:\s*[>|]-?$/;

/** Strip one comment level from every commented-out YAML line (keys, list items and the
 *  continuation lines of block scalars), leaving prose comments alone. */
function uncommentOnce(text: string): string {
  let blockIndent: number | null = null;
  return text
    .split("\n")
    .map((line) => {
      const commented = line.match(/^(\s*)# (.*)$/);
      if (blockIndent !== null) {
        const content = commented ? commented[1] + commented[2] : line;
        const indent = content.length - content.trimStart().length;
        if (commented && content.trim() && indent > blockIndent) return content;
        blockIndent = null;
      }
      const key = line.match(COMMENTED_KEY);
      if (!key) return line;
      const uncommented = key[1] + line.slice(key[1].length + 2);
      if (BLOCK_SCALAR.test(uncommented)) blockIndent = uncommented.length - uncommented.trimStart().length;
      return uncommented;
    })
    .join("\n");
}

function uncommentAll(text: string): string {
  let current = text;
  for (;;) {
    const next = uncommentOnce(current);
    if (next === current) return current;
    current = next;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Sections whose keys are user-chosen names (profile names, env var names). */
const NAMED_ENTRY_SECTIONS = new Set(["profiles", "startupEnvs"]);

/** `a.b` path for a key; array items collapse to `[]` and named entries to `*`. */
function childPath(prefix: string, key: string): string {
  if (NAMED_ENTRY_SECTIONS.has(prefix)) return `${prefix}.*`;
  return prefix ? `${prefix}.${key}` : key;
}

/** Every key path in a parsed YAML document. */
function documentPaths(value: unknown, prefix = ""): Set<string> {
  const paths = new Set<string>();
  if (Array.isArray(value)) {
    for (const item of value) for (const path of documentPaths(item, `${prefix}[]`)) paths.add(path);
  } else if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const path = childPath(prefix, key);
      paths.add(path);
      for (const nested of documentPaths(child, path)) paths.add(nested);
    }
  }
  return paths;
}

/** Wrap a parsed document so every key the parser looks up (present or not) is recorded. */
function recordReads<T>(value: T, reads: Set<string>, prefix = ""): T {
  if (typeof value !== "object" || value === null) return value;
  return new Proxy(value, {
    get(target, key, receiver): unknown {
      const child: unknown = Reflect.get(target, key, receiver);
      if (typeof key !== "string") return child;
      if (Array.isArray(target)) {
        return /^\d+$/.test(key) ? recordReads(child, reads, `${prefix}[]`) : child;
      }
      const path = childPath(prefix, key);
      reads.add(path);
      return recordReads(child, reads, path);
    },
  });
}

/** Keys the parser still looks up only to warn that they are gone. */
const LEGACY_KEYS = new Set(["services"]);

function fullTemplateDocument(): Record<string, unknown> {
  const parsed: unknown = Bun.YAML.parse(
    uncommentAll(
      buildStarterTemplate({
        projectName: "example",
        mainBranch: "main",
        defaultAgent: "claude",
        packageManager: "bun",
      }),
    ),
  );
  if (!isPlainObject(parsed)) throw new Error("uncommented template is not a YAML mapping");
  return parsed;
}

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

describe("detectDefaultAgent", () => {
  it("picks the first installed agent in registry order", () => {
    expect(detectDefaultAgent((binary) => binary === "opencode" || binary === "codex")).toBe("codex");
    expect(detectDefaultAgent((binary) => binary === "pi")).toBe("pi");
  });

  it("falls back to claude when no agent is installed", () => {
    expect(detectDefaultAgent(() => false)).toBe("claude");
  });
});

describe("starter template completeness", () => {
  it("uncomments into a document the config parser accepts in full", () => {
    const config = parseProjectConfig(fullTemplateDocument());

    expect(config.workspace.ide).toBe("cursor");
    expect(config.workspace.defaultAgentMode).toBe("chat");
    expect(config.workspace.autoPull).toEqual({ enabled: false, intervalSeconds: 300 });
    expect(config.profiles.default.yolo).toBe(true);
    expect(config.profiles.default.envPassthrough).toEqual(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);
    expect(config.profiles.default.panes.map((pane) => pane.id)).toEqual(["agent", "app", "shell"]);
    expect(config.profiles.sandbox.runtime).toBe("docker");
    expect(config.profiles.sandbox.image).toBe("ghcr.io/your-org/your-image:latest");
    expect(config.profiles.sandbox.mounts).toHaveLength(1);
    expect(config.integrations.github.linkedRepos).toHaveLength(1);
    expect(config.integrations.linear.watchTeams).toEqual(["ENG", "OPS"]);
    expect(config.lifecycleHooks.postCreate).toBe("bun install");
    expect(config.autoName?.systemPrompt).toBe("Generate a short kebab-case git branch name.");
    expect(config.oneshot.systemPrompt).toBe("Finish the task without asking questions, then open a pull request.");
  });

  it("documents every key the config parser reads", () => {
    const document = fullTemplateDocument();
    const reads = new Set<string>();
    parseProjectConfig(recordReads(document, reads));

    const documented = documentPaths(document);
    const missing = [...reads].filter((path) => !documented.has(path) && !LEGACY_KEYS.has(path));

    // Sanity check that the proxy really saw the parser walk into nested sections.
    expect(reads).toContain("profiles.*.panes[].workingDir");
    expect(reads).toContain("integrations.linear.watchTeams");
    expect(missing).toEqual([]);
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
    // Branch auto-naming has no opencode backend, so it stays on claude.
    expect(template).toContain("\n  provider: claude\n");
    expect(template).not.toContain("provider: opencode");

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
    expect(template).toContain("\n    yolo: true\n");
    expect(template).toContain("# ide: cursor");
    expect(template).toContain("# oneshot:");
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
    expect(template).toContain("\nauto_name:\n");
    expect(template).toContain("# startupEnvs become runtime env vars for panes, agents, and hooks.");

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
    expect(config.autoName).toEqual({ provider: "claude" });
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

describe("writeDefaultProjectConfig", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function tempRepo(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "webmux-default-config-"));
    tempDirs.push(dir);
    return dir;
  }

  it("writes the template when the repo has no config", async () => {
    const dir = await tempRepo();

    const result = writeDefaultProjectConfig(dir, () => "name: fresh\n");

    expect(result).toEqual({ created: true, configPath: join(dir, ".webmux.yaml") });
    expect(await readFile(join(dir, ".webmux.yaml"), "utf8")).toBe("name: fresh\n");
  });

  it("writes the real starter template by default", async () => {
    const dir = await tempRepo();
    Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });

    expect(writeDefaultProjectConfig(dir).created).toBe(true);
    const written = await readFile(join(dir, ".webmux.yaml"), "utf8");
    expect(written).toContain("This is webmux's default config.");
    expect(written).toContain("yolo: true");
  });

  it("leaves an existing .webmux.yaml untouched", async () => {
    const dir = await tempRepo();
    await Bun.write(join(dir, ".webmux.yaml"), "name: mine\n");

    const result = writeDefaultProjectConfig(dir, () => "name: template\n");

    expect(result).toEqual({ created: false, configPath: join(dir, ".webmux.yaml") });
    expect(await readFile(join(dir, ".webmux.yaml"), "utf8")).toBe("name: mine\n");
  });

  it("treats a .webmux.local.yaml as an existing config", async () => {
    const dir = await tempRepo();
    await Bun.write(join(dir, ".webmux.local.yaml"), "name: local\n");

    const result = writeDefaultProjectConfig(dir, () => "name: template\n");

    expect(result).toEqual({ created: false, configPath: join(dir, ".webmux.local.yaml") });
    expect(await Bun.file(join(dir, ".webmux.yaml")).exists()).toBe(false);
  });

  it("keeps the other writer's file when it lands between the check and the write", async () => {
    const dir = await tempRepo();
    const configPath = join(dir, ".webmux.yaml");

    const result = writeDefaultProjectConfig(dir, () => {
      writeFileSync(configPath, "name: racer\n");
      return "name: template\n";
    });

    expect(result).toEqual({ created: false, configPath });
    expect(await readFile(configPath, "utf8")).toBe("name: racer\n");
  });
});
