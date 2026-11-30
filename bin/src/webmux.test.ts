import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CommandUsageError } from "./commands";
import { checkJsonSupport, parseRootArgs, wantsJson } from "./webmux";

const tempDirs: string[] = [];
const decoder = new TextDecoder();
const webmuxEntry = join(dirname(fileURLToPath(import.meta.url)), "webmux.ts");
const originalPort = process.env.PORT;
const originalWorktreeId = process.env.WEBMUX_WORKTREE_ID;

function runOrThrow(cmd: string[], cwd: string): void {
  const result = Bun.spawnSync(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  if (result.exitCode === 0) {
    return;
  }

  throw new Error(decoder.decode(result.stderr).trim());
}

async function initRepo(repoRoot: string): Promise<void> {
  runOrThrow(["git", "init", "-b", "main"], repoRoot);
  runOrThrow(["git", "config", "user.name", "Webmux Test"], repoRoot);
  runOrThrow(["git", "config", "user.email", "webmux@example.com"], repoRoot);
  await Bun.write(join(repoRoot, "README.md"), "# test\n");
  runOrThrow(["git", "add", "README.md"], repoRoot);
  runOrThrow(["git", "commit", "-m", "init"], repoRoot);
}

describe("webmux entrypoint", () => {
  beforeEach(() => {
    delete process.env.WEBMUX_WORKTREE_ID;
  });

  afterEach(async () => {
    if (originalPort === undefined) {
      delete process.env.PORT;
    } else {
      process.env.PORT = originalPort;
    }
    if (originalWorktreeId === undefined) {
      delete process.env.WEBMUX_WORKTREE_ID;
    } else {
      process.env.WEBMUX_WORKTREE_ID = originalWorktreeId;
    }
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("parses serve flags after the subcommand", () => {
    delete process.env.PORT;

    expect(parseRootArgs(["serve", "--port", "8080", "--debug"])).toEqual({
      port: 8080,
      portExplicit: true,
      debug: true,
      app: false,
      json: false,
      command: "serve",
      commandArgs: [],
    });
  });

  it("parses the global --json, and finds a --json among the command's own arguments", () => {
    delete process.env.PORT;

    expect(parseRootArgs(["--json", "list"])).toMatchObject({ json: true, command: "list", commandArgs: [] });
    expect(parseRootArgs(["list", "--json"])).toMatchObject({ json: false, command: "list", commandArgs: ["--json"] });
    expect(wantsJson(parseRootArgs(["--json", "list"]))).toBe(true);
    expect(wantsJson(parseRootArgs(["show", "feature/x", "--json"]))).toBe(true);
    expect(wantsJson(parseRootArgs(["send", "feature/x", "--prompt", "--json"]))).toBe(false);
    expect(wantsJson(parseRootArgs(["init", "--json"]))).toBe(false);
  });

  it("rejects the global --json before a command without JSON output, except oneshot", () => {
    expect(() => checkJsonSupport("update", true)).toThrow(new CommandUsageError("webmux update has no JSON output"));
    expect(() => checkJsonSupport("oneshot", true)).not.toThrow();
    expect(() => checkJsonSupport("list", true)).not.toThrow();
    expect(() => checkJsonSupport("update", false)).not.toThrow();
  });

  it("skips empty arguments before the command and after serve", () => {
    delete process.env.PORT;

    expect(parseRootArgs(["", "list", "--all"])).toMatchObject({ command: "list", commandArgs: ["--all"] });
    expect(parseRootArgs(["serve", "", "--debug"])).toMatchObject({ command: "serve", debug: true, commandArgs: [] });
  });

  it("throws usage errors for an unknown command or a non-numeric --port", () => {
    expect(() => parseRootArgs(["bogus"])).toThrow(new CommandUsageError("Unknown command or option: bogus"));
    expect(() => parseRootArgs(["--port", "abc", "list"])).toThrow(new CommandUsageError("--port requires a numeric value"));
  });

  it("exits 2 with the command synopsis on a usage error", () => {
    const result = Bun.spawnSync(["bun", webmuxEntry, "project", "list"], { stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(2);
    expect(decoder.decode(result.stderr)).toBe("error: Unknown project subcommand: list\nusage: webmux project ls | add [<path>] | rm <prefix>\n");
  });

  it("parses --app flag", () => {
    delete process.env.PORT;

    expect(parseRootArgs(["serve", "--app"])).toEqual({
      port: 5111,
      portExplicit: false,
      debug: false,
      app: true,
      json: false,
      command: "serve",
      commandArgs: [],
    });
  });

  it("treats PORT from env as an explicit port", () => {
    process.env.PORT = "5500";

    expect(parseRootArgs(["serve"])).toEqual({
      port: 5500,
      portExplicit: true,
      debug: false,
      app: false,
      json: false,
      command: "serve",
      commandArgs: [],
    });
  });

  it("leaves service subcommand flags untouched", () => {
    delete process.env.PORT;

    expect(parseRootArgs(["service", "install", "--port", "8080"])).toEqual({
      port: 5111,
      portExplicit: false,
      debug: false,
      app: false,
      json: false,
      command: "service",
      commandArgs: ["install", "--port", "8080"],
    });
  });

  it("parses prune as a worktree command", () => {
    delete process.env.PORT;

    expect(parseRootArgs(["prune"])).toEqual({
      port: 5111,
      portExplicit: false,
      debug: false,
      app: false,
      json: false,
      command: "prune",
      commandArgs: [],
    });
  });

  it("parses label as a worktree command", () => {
    delete process.env.PORT;

    expect(parseRootArgs(["label", "feature/search", "--text", "Search ranking"])).toEqual({
      port: 5111,
      portExplicit: false,
      debug: false,
      app: false,
      json: false,
      command: "label",
      commandArgs: ["feature/search", "--text", "Search ranking"],
    });
  });

  it("ignores an inherited PORT for the port command so it finds the live server", () => {
    process.env.PORT = "4100";

    expect(parseRootArgs(["port", "get", "web", "--port", "5173"])).toEqual({
      port: 5111,
      portExplicit: false,
      debug: false,
      app: false,
      json: false,
      command: "port",
      commandArgs: ["get", "web", "--port", "5173"],
    });
    expect(parseRootArgs(["--port", "6000", "port", "get", "web"]).port).toBe(6000);
  });

  it("treats artifact as a worktree command that ignores an inherited PORT", () => {
    process.env.PORT = "4100";

    expect(parseRootArgs(["artifact", "add", "plan.md", "--title", "Plan"])).toEqual({
      port: 5111,
      portExplicit: false,
      debug: false,
      app: false,
      json: false,
      command: "artifact",
      commandArgs: ["add", "plan.md", "--title", "Plan"],
    });
    expect(parseRootArgs(["--port", "6000", "artifact", "ls"]).port).toBe(6000);
  });

  it("ignores an inherited PORT for every command inside a worktree shell", () => {
    process.env.PORT = "4100";
    process.env.WEBMUX_WORKTREE_ID = "wt_test";

    expect(parseRootArgs(["send", "feature/search", "--prompt", "hi"])).toEqual({
      port: 5111,
      portExplicit: false,
      debug: false,
      app: false,
      json: false,
      command: "send",
      commandArgs: ["feature/search", "--prompt", "hi"],
    });
    expect(parseRootArgs(["list"])).toMatchObject({ port: 5111, portExplicit: false });
    expect(parseRootArgs(["oneshot"])).toMatchObject({ port: 5111, portExplicit: false });
    expect(parseRootArgs(["serve"])).toMatchObject({ port: 5111, portExplicit: false });
  });

  it("honors an explicit --port flag inside a worktree shell", () => {
    process.env.PORT = "4100";
    process.env.WEBMUX_WORKTREE_ID = "wt_test";

    expect(parseRootArgs(["--port", "6000", "list"])).toMatchObject({ port: 6000, portExplicit: true });
    expect(parseRootArgs(["--port", "6000", "port", "get", "web"])).toMatchObject({ port: 6000, portExplicit: true });
  });

  it("keeps an inherited PORT outside a worktree shell", () => {
    process.env.PORT = "4100";

    expect(parseRootArgs(["list"])).toMatchObject({ port: 4100, portExplicit: true });
    expect(parseRootArgs(["--port", "6000", "list"])).toMatchObject({ port: 6000, portExplicit: true });
  });

  it("resolves the project from a subdirectory", async () => {
    const repoRoot = await mkdtemp(join(tmpdir(), "webmux-cli-"));
    tempDirs.push(repoRoot);

    await initRepo(repoRoot);
    await Bun.write(join(repoRoot, ".webmux.yaml"), "name: Test\n");

    const nestedDir = join(repoRoot, "nested", "dir");
    await mkdir(nestedDir, { recursive: true });

    // Isolate HOME so live-server discovery (~/.webmux/instances) sees an empty
    // dir, not the dev machine's real running server.
    const home = await mkdtemp(join(tmpdir(), "webmux-home-"));
    tempDirs.push(home);

    const result = Bun.spawnSync(["bun", webmuxEntry, "open", "missing-branch"], {
      cwd: nestedDir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOME: home, PORT: "1" },
    });
    const stderr = decoder.decode(result.stderr).trim();

    expect(result.exitCode).toBe(5);
    expect(stderr).not.toContain("No .webmux.yaml found in this directory.");
    expect(stderr).toContain("error: Could not connect to webmux server on port 1. Is it running?");
  });
});
