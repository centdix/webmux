#!/usr/bin/env bun

import { resolve, dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import pkg from "../../package.json";
import { webmuxConfigEnvPath } from "../../backend/src/adapters/webmux-paths";
import { applyEnvText } from "./env-file";
import { CommandUsageError, ROOT_FLAGS, commandWantsJson, getCommandUsage, isCommandName, isWorktreeCommandName, parseNoArgCommand, supportsJson, tokenizeArgs, type CommandName, type WorktreeCommandName } from "./commands";
import { reportError } from "./errors";
import { EXIT_CODES } from "./exit-codes";
import { getRootUsage } from "./help";

// ── Helpers ──────────────────────────────────────────────────────────────────

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type RootCommand = CommandName | null;

interface ParsedRootArgs {
  port: number;
  /** True when the port came from the user (--server flag or WEBMUX_PORT
   *  env). When false (the default 5111), server-backed CLI commands resolve to
   *  the live server for this project instead of assuming 5111. */
  portExplicit: boolean;
  debug: boolean;
  app: boolean;
  /** The global `--json`, given before the command. */
  json: boolean;
  command: RootCommand;
  commandArgs: string[];
}

/** Global options come before the command; `serve` also takes them after it.
 *  Every other argument after the command is passed to the command untouched. */
export function parseRootArgs(args: string[]): ParsedRootArgs {
  let port = parseInt(process.env.WEBMUX_PORT || "5111", 10);
  let portExplicit = process.env.WEBMUX_PORT !== undefined;
  let debug = false;
  let app = false;
  let json = false;
  let deprecatedPort = false;
  let command: RootCommand = null;
  let commandIndex = args.length;
  const serveArgIndexes = new Set<number>();
  const rootFlagNames = new Set(ROOT_FLAGS.map((flag) => flag.name));

  for (const token of tokenizeArgs(args, ROOT_FLAGS)) {
    const arg = args[token.index] ?? "";
    if (command !== null && command !== "serve") break;
    if (token.kind === "positional" && token.value === "") continue;

    // Only the exact spellings: `--server=N`, `--app=x` and grouped `-Vh` are not global options.
    if (token.kind !== "option" || !rootFlagNames.has(token.name) || arg !== token.rawName) {
      if (command === "serve") {
        serveArgIndexes.add(token.index);
      } else if (token.kind === "positional" && isCommandName(arg)) {
        command = arg;
        commandIndex = token.index;
      } else {
        throw new CommandUsageError(`Unknown command or option: ${arg}`);
      }
      continue;
    }

    switch (token.name) {
      case "port":
        deprecatedPort = true;
      // falls through: `--port` is a deprecated alias of `--server` (serve only)
      case "server":
        port = parseInt(token.value ?? "", 10);
        if (Number.isNaN(port)) {
          throw new CommandUsageError(`--${token.name} requires a numeric value`);
        }
        portExplicit = true;
        break;
      case "app":
        app = true;
        break;
      case "json":
        json = true;
        break;
      case "debug":
        debug = true;
        break;
      case "version":
        console.log(pkg.version);
        process.exit(0);
        break;
      case "help":
        console.log(command === "serve" ? getCommandUsage("serve") : getRootUsage());
        process.exit(0);
    }
  }

  if (deprecatedPort) {
    if (command !== "serve") throw new CommandUsageError("Unknown command or option: --port");
    console.error("warning: --port is deprecated, use --server (reinstall the service with `webmux service install` to update it)");
  }

  const commandArgs = command === "serve"
    ? args.filter((_, index) => serveArgIndexes.has(index))
    : args.slice(commandIndex + 1);

  return {
    port,
    portExplicit,
    debug,
    app,
    json,
    command,
    commandArgs,
  };
}

function isWorktreeCommand(command: RootCommand): command is WorktreeCommandName {
  return command !== null && isWorktreeCommandName(command);
}

/** True when the command line asks for JSON: the global `--json`, or `--json` among the command's own arguments. */
export function wantsJson(parsed: Pick<ParsedRootArgs, "json" | "command" | "commandArgs">): boolean {
  return parsed.json || (parsed.command !== null && commandWantsJson(parsed.command, parsed.commandArgs));
}

/** The global `--json` before a command without JSON output is a usage error. */
export function checkJsonSupport(command: RootCommand, json: boolean): void {
  if (json && command !== null && !supportsJson(command)) {
    throw new CommandUsageError(`webmux ${command} has no JSON output`);
  }
}

/** Runs a command entry point and exits with its code, or with the code of the error it throws. */
async function exitWith(command: CommandName, run: () => number | Promise<number>, json = false): Promise<never> {
  let code: number;
  try {
    code = await run();
  } catch (error) {
    code = reportError(error, { command, json });
  }
  process.exit(code);
}

/** Runs a no-argument command's handler, printing its usage for `--help`. */
function parseNoArgs(command: CommandName, args: string[]): boolean {
  if (parseNoArgCommand(command, args) !== null) return true;
  console.log(getCommandUsage(command));
  return false;
}

async function runUpdate(): Promise<number> {
  console.log("Updating webmux to the latest version...");
  const proc = Bun.spawn(["bun", "install", "--global", "webmux@latest"], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) return code;
  const { listInstalledServices, updateExitCode, updateInstalledService } = await import("./service-restart.ts");
  const services = listInstalledServices();
  if (services.length === 0) return 0;
  const whichResult = Bun.spawnSync(["which", "webmux"], { stdout: "pipe", stderr: "pipe" });
  const webmuxPath = whichResult.success ? whichResult.stdout.toString().trim() : "";
  console.log(`\nRefreshing ${services.length} installed webmux service(s) to pick up the new version...`);
  const outcomes: Awaited<ReturnType<typeof updateInstalledService>>[] = [];
  for (const svc of services) {
    const outcome = await updateInstalledService(svc, webmuxPath);
    outcomes.push(outcome);
    const parts: string[] = [];
    if (outcome.regenerated) parts.push("regenerated unit");
    if (outcome.restarted) parts.push("restarted");
    if (!outcome.regenerated && !outcome.restarted && !outcome.error) parts.push("no change");
    const status = outcome.error
      ? `failed — ${outcome.error}`
      : parts.join(", ");
    console.log(`  ${svc.name}: ${status}`);
  }
  return updateExitCode(code, outcomes);
}

// ── Load env files from CWD (.env.local overrides .env) ─────────────────────

/** Load a `.env` file into `process.env`, returning every key it defines (see
 *  applyEnvText). Those keys are the launch project's env: webmux tracks them so
 *  it can keep them out of the tmux server's *global* environment (see
 *  WEBMUX_PROJECT_ENV_KEYS), where they would otherwise leak into every
 *  project's sessions and panes. */
async function loadEnvFile(path: string): Promise<string[]> {
  if (!existsSync(path)) return [];
  return applyEnvText(await Bun.file(path).text(), process.env);
}

// ── Browser app mode ─────────────────────────────────────────────────────────

function findBrowserBinary(): string | null {
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        ]
      : [
          "google-chrome",
          "google-chrome-stable",
          "chromium",
          "chromium-browser",
          "microsoft-edge",
          "brave-browser",
        ];

  for (const candidate of candidates) {
    const found = candidate.startsWith("/")
      ? existsSync(candidate)
      : Bun.spawnSync(["which", candidate], { stdout: "pipe", stderr: "pipe" }).success;
    if (found) return candidate;
  }
  return null;
}

function openAppMode(url: string): void {
  const browser = findBrowserBinary();
  if (!browser) {
    console.log(`[app] No Chromium-based browser found — open ${url} manually`);
    return;
  }
  console.log(`[app] Opening ${url} in app mode`);
  Bun.spawn([browser, `--app=${url}`], {
    stdout: "ignore",
    stderr: "ignore",
  });
}

// ── Prefixed output ──────────────────────────────────────────────────────────

function pipeWithPrefix(
  stream: ReadableStream<Uint8Array>,
  prefix: string,
  onTrigger?: { text: string; callback: (line: string) => void },
): void {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fired = false;

  (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        console.log(`${prefix} ${line}`);
        if (onTrigger && !fired && line.includes(onTrigger.text)) {
          fired = true;
          onTrigger.callback(line);
        }
      }
    }
    if (buffer) {
      console.log(`${prefix} ${buffer}`);
    }
  })();
}

async function main(args: string[] = process.argv.slice(2)): Promise<void> {
  // This CLI's own JS bundle, mounted into docker sandboxes so agents there can
  // run `webmux`. Set in this process so the `serve` backend (which inherits
  // it) sees it.
  // Always the running bundle, never an inherited value from another install.
  // Absent when running from source (`bin/src/webmux.ts`).
  if (import.meta.path.endsWith(".js")) Bun.env.WEBMUX_CLI_ENTRY = import.meta.path;
  // Internal: called by shell completion scripts
  if (args[0] === "--completions") {
    const { handleCompletions } = await import("./completions.ts");
    handleCompletions(args.slice(1));
    return;
  }

  let parsed: ParsedRootArgs;

  try {
    parsed = parseRootArgs(args);
  } catch (error) {
    // The root parser failed, so which `--json` is a flag is unknown: any literal one asks for a JSON error.
    process.exit(reportError(error, { command: null, json: args.includes("--json") }));
  }

  const json = wantsJson(parsed);
  try {
    checkJsonSupport(parsed.command, parsed.json);
  } catch (error) {
    process.exit(reportError(error, { command: parsed.command, json }));
  }

  if (parsed.command === "help") {
    const { runHelpCommand } = await import("./help.ts");
    await exitWith("help", () => runHelpCommand(parsed.commandArgs, { json }), json);
  }

  if (parsed.command === "completion") {
    const { runCompletionCommand } = await import("./completions.ts");
    await exitWith("completion", () => runCompletionCommand(parsed.commandArgs));
  }

  if (parsed.command === "init") {
    await exitWith("init", async () => {
      if (parseNoArgs("init", parsed.commandArgs)) await import("./init.ts");
      return 0;
    });
  }

  if (parsed.command === "service") {
    const { default: service } = await import("./service.ts");
    process.exit(await service(parsed.commandArgs, json));
  }

  if (parsed.command === "update") {
    await exitWith("update", async () => parseNoArgs("update", parsed.commandArgs) ? await runUpdate() : 0);
  }

  const projectEnvKeys = new Set<string>();
  for (const key of await loadEnvFile(resolve(process.cwd(), ".env.local"))) projectEnvKeys.add(key);
  for (const key of await loadEnvFile(resolve(process.cwd(), ".env"))) projectEnvKeys.add(key);

  // webmux's own global config env (`~/.config/webmux/.env`): machine-wide
  // secrets like LINEAR_API_KEY the single service reads regardless of which
  // directory it runs from. Loaded last so an already-set value wins — the unit
  // and the launch project's `.env` both take precedence. Its keys join
  // projectEnvKeys so they're stripped from the tmux global environment like any
  // other secret webmux loads, rather than leaking into every session and pane.
  for (const key of await loadEnvFile(webmuxConfigEnvPath())) projectEnvKeys.add(key);

  // When the user didn't pin a port, point CLI commands at the live server
  // rather than the 5111 default. The running server is often elsewhere (e.g.
  // a service installed on 5112); server-backed commands like `oneshot` would
  // otherwise fail to connect.
  let effectivePort = parsed.port;
  if (!parsed.portExplicit) {
    const { resolveLiveServerPort } = await import("./instance-port.ts");
    const resolved = resolveLiveServerPort({ defaultPort: parsed.port });
    effectivePort = resolved.port;
    if (parsed.debug && resolved.source !== "default") {
      console.error(`[webmux] resolved port ${resolved.port} from live instance`);
    }
  }

  if (parsed.command === "oneshot") {
    const { runOneshotCommand } = await import("./oneshot.ts");
    const exitCode = await runOneshotCommand(parsed.commandArgs, effectivePort, { json });
    process.exit(exitCode);
  }

  if (parsed.command === "project") {
    const { runProjectCommand } = await import("./project-commands.ts");
    const exitCode = await runProjectCommand(parsed.commandArgs, effectivePort, { json });
    process.exit(exitCode);
  }

  if (isWorktreeCommand(parsed.command)) {
    const { runWorktreeCommand } = await import("./worktree-commands.ts");
    const exitCode = await runWorktreeCommand({
      command: parsed.command,
      args: parsed.commandArgs,
      projectDir: process.cwd(),
      port: effectivePort,
      json,
    });
    process.exit(exitCode);
  }

  if (parsed.command === null) {
    const { runHelpCommand } = await import("./help.ts");
    process.exit(runHelpCommand([], { json }));
  }

  if (parsed.commandArgs[0] !== undefined) {
    const [extra] = parsed.commandArgs;
    const message = extra.startsWith("-") ? `Unknown option: ${extra}` : `Unexpected argument: ${extra}`;
    process.exit(reportError(new CommandUsageError(message), { command: "serve" }));
  }

  const { checkDependencies, printDependencyReport } = await import("./deps.ts");
  if (!printDependencyReport(checkDependencies())) process.exit(EXIT_CODES.failed);

  // No `.webmux.yaml` requirement here: the server serves every known project
  // (from ~/.webmux/projects.json) on one port and auto-adds the cwd repo when
  // it is a webmux project. Running from a fresh dir just shows the empty state.

  const baseEnv = {
    ...process.env,
    PORT: String(parsed.port),
    WEBMUX_PROJECT_DIR: process.cwd(),
    // Tell the backend which keys came from the launch project's `.env` so it can
    // strip them from the tmux server's global environment (see tmux adapter).
    ...(projectEnvKeys.size > 0 ? { WEBMUX_PROJECT_ENV_KEYS: [...projectEnvKeys].join(",") } : {}),
    ...(parsed.debug ? { WEBMUX_DEBUG: "1" } : {}),
  };

  const children: Subprocess[] = [];
  let exiting = false;
  let exitCode = 0;

  function cleanup(nextExitCode = 0) {
    if (exiting) return;
    exiting = true;
    exitCode = nextExitCode;
    for (const child of children) {
      try { child.kill("SIGTERM"); } catch {}
    }
    setTimeout(() => {
      for (const child of children) {
        try { child.kill("SIGKILL"); } catch {}
      }
      process.exit(exitCode);
    }, 1000).unref();
  }

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  const backendEntry = join(PKG_ROOT, "backend", "dist", "server.js");
  const staticDir = join(PKG_ROOT, "frontend", "dist");

  if (!existsSync(staticDir)) {
    console.error(
      `Error: frontend/dist/ not found. Run 'bun run build' first.`,
    );
    process.exit(1);
  }

  console.log(`Starting webmux on port ${parsed.port}...`);

  const be = Bun.spawn(["bun", backendEntry], {
    env: { ...baseEnv, WEBMUX_STATIC_DIR: staticDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(be);

  if (parsed.app) {
    pipeWithPrefix(be.stdout, "[BE]", {
      text: "Dev Dashboard API running at",
      callback: (line) => {
        // Backend logs the actual bound port (which may differ from parsed.port
        // when the requested port was taken and we fell back to a free one).
        const match = line.match(/https?:\/\/[^\s]+/);
        openAppMode(match?.[0] ?? `http://localhost:${parsed.port}`);
      },
    });
  } else {
    pipeWithPrefix(be.stdout, "[BE]");
  }
  pipeWithPrefix(be.stderr, "[BE]");

  cleanup(await be.exited);
}

if (import.meta.main) {
  await main();
}
