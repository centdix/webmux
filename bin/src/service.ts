import * as p from "@clack/prompts";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { run, getGitRoot, detectProjectName } from "./shared.ts";
import type { RunResult } from "./shared.ts";
import { CommandUsageError, parseCommandArgs, requireSubcommand } from "./commands";
import { refuseRestartDuringChatTurns } from "./chat-turns-guard";
import { checkDependencies, printDependencyReport } from "./deps.ts";
import { NotFoundError, reportError } from "./errors";
import { EXIT_CODES } from "./exit-codes";
import { formatCommandHelp } from "./help";
import { formatJson } from "./output";
import { isInteractive } from "./stdin";
import { createProjectsRegistry } from "../../backend/src/adapters/projects-registry";

// ── Types ───────────────────────────────────────────────────────────────────

export type Platform = "linux" | "darwin";
type Command = [bin: string, args: string[]];

export interface ServiceConfig {
  platform: Platform;
  serviceName: string;
  webmuxPath: string;
  port: number;
  /** Extra environment variables to bake into the unit (LINEAR_API_KEY etc.).
   *  PORT / PATH are managed by the generator and must not be passed here. */
  envVars: Record<string, string>;
}

/** Env vars webmux reads at runtime that are worth auto-detecting from the
 *  installing shell's environment. Limited to credentials/integrations users
 *  typically `export` in their dotfiles — not knobs like WEBMUX_DEBUG. */
export const AUTO_PICKUP_ENV_VARS = ["LINEAR_API_KEY"] as const;

/** Env-var names the generator owns and refuses to accept as user envVars —
 *  the unit file sets them separately. */
const RESERVED_ENV_KEYS = new Set(["PORT", "WEBMUX_PORT", "WEBMUX_PROJECT_DIR", "PATH"]);

// ── Platform helpers ────────────────────────────────────────────────────────

function getPlatform(): Platform | null {
  const plat = process.platform;
  if (plat === "linux" || plat === "darwin") return plat;
  return null;
}

function resolveWebmuxPath(): string | null {
  const result = run("which", ["webmux"]);
  if (!result.success) return null;
  return result.stdout.toString().trim();
}

/** Decide whether a repo should be persisted to projects.json. webmux is a
 *  single machine-wide service that serves everything in projects.json, so a
 *  webmux project that isn't registered yet is registered the same way
 *  `webmux project add` would. Used by `service install` (the current repo).
 *  Skipped when there's no path, when it has no webmux config, or when it is
 *  already registered. */
export function shouldPersistProject(root: string | null, hasWebmuxConfig: boolean, existingPaths: string[]): boolean {
  if (!root || !hasWebmuxConfig) return false;
  return !existingPaths.includes(root);
}

/** Whether `root` is a webmux project (carries a config file). */
function hasWebmuxConfig(root: string): boolean {
  return existsSync(join(root, ".webmux.yaml")) || existsSync(join(root, ".webmux.local.yaml"));
}

/** I/O wrapper: the current repo when `service install` should register it,
 *  else null. Decided ahead of the confirmation prompt for the plan preview;
 *  the actual write happens after confirmation. */
function cwdProjectToPersist(): string | null {
  const gitRoot = getGitRoot();
  if (!gitRoot) return null;
  const existingPaths = createProjectsRegistry()
    .list()
    .map((entry) => entry.path);
  return shouldPersistProject(gitRoot, hasWebmuxConfig(gitRoot), existingPaths) ? gitRoot : null;
}

function formatCommand([bin, args]: Command): string {
  return [bin, ...args].join(" ");
}

function runCommand(cmd: Command): RunResult {
  return run(cmd[0], cmd[1]);
}

function printRunResult(result: RunResult): void {
  console.log(result.stdout.toString());
  const err = result.stderr.toString().trim();
  if (err) console.error(err);
}

// ── Service file paths ──────────────────────────────────────────────────────

function systemdUnitPath(serviceName: string): string {
  return join(homedir(), ".config", "systemd", "user", `${serviceName}.service`);
}

function launchdPlistPath(serviceName: string): string {
  return join(homedir(), "Library", "LaunchAgents", `com.webmux.${serviceName}.plist`);
}

function serviceFilePath(config: ServiceConfig): string {
  if (config.platform === "linux") return systemdUnitPath(config.serviceName);
  return launchdPlistPath(config.serviceName);
}

// ── Service file content ────────────────────────────────────────────────────

const FNM_SHELL_LINK_RE = /^(.*\/fnm_multishells\/[^/]+)(\/.*)?$/;

/** fnm puts a per-shell symlink on PATH that is gone after a reboot, which would leave the service, and every
 *  agent it starts, without node. Swap it for its target; only one level, so fnm's `default` alias still applies. */
export function stableServicePath(path: string): string {
  const entries = path.split(":").flatMap((entry) => {
    const match = FNM_SHELL_LINK_RE.exec(entry);
    if (!match) return [entry];
    const [, link, rest = ""] = match;
    try {
      return [resolve(dirname(link), readlinkSync(link)) + rest];
    } catch {
      return [];
    }
  });
  return [...new Set(entries)].join(":");
}

function generateSystemdUnit(config: ServiceConfig): string {
  // Sort by key so reinstalls / regenerations produce stable output regardless
  // of which order the user passed --env flags or which order Object.keys
  // happens to iterate.
  const extra = Object.keys(config.envVars)
    .sort()
    .map((key) => `Environment=${key}=${config.envVars[key]}`)
    .join("\n");
  return `[Unit]
Description=webmux dashboard

[Service]
Type=simple
# webmux starts the tmux server, which lands in this unit's cgroup: only stop webmux itself on restart, so agent sessions survive.
KillMode=process
ExecStart=${config.webmuxPath} serve --server ${config.port}
WorkingDirectory=${homedir()}
Restart=on-failure
RestartSec=5
Environment=PATH=${stableServicePath(process.env.PATH ?? "")}${extra ? "\n" + extra : ""}

[Install]
WantedBy=default.target
`;
}

function escapePlistText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function generateLaunchdPlist(config: ServiceConfig): string {
  const logPath = join(homedir(), "Library", "Logs", `webmux-${config.serviceName}.log`);
  const extra = Object.keys(config.envVars)
    .sort()
    .map(
      (key) => `    <key>${escapePlistText(key)}</key>\n    <string>${escapePlistText(config.envVars[key])}</string>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.webmux.${config.serviceName}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${config.webmuxPath}</string>
    <string>serve</string>
    <string>--server</string>
    <string>${config.port}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${homedir()}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${logPath}</string>
  <key>StandardErrorPath</key>
  <string>${logPath}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${stableServicePath(process.env.PATH ?? "")}</string>${extra ? "\n" + extra : ""}
  </dict>
</dict>
</plist>
`;
}

export function generateServiceFile(config: ServiceConfig): string {
  if (config.platform === "linux") return generateSystemdUnit(config);
  return generateLaunchdPlist(config);
}

const SYSTEMD_PORT_RE = /--(?:server|port)\s+(\d+)/;
const LAUNCHD_PORT_RE = /<string>--(?:server|port)<\/string>\s*<string>(\d+)<\/string>/;
const SYSTEMD_ENV_RE = /^Environment=([A-Za-z_][A-Za-z0-9_]*)=(.*)$/gm;
const LAUNCHD_ENV_DICT_RE = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/;
const LAUNCHD_ENV_ENTRY_RE = /<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g;

/** Parse the `--server N` value (or the legacy `--port N`) out of an installed unit file (systemd or
 *  launchd). Used to keep a reinstall idempotent (reuse the running port) and
 *  to regenerate units on `webmux update`. */
export function readPortFromUnit(filePath: string): number | null {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const regex = filePath.endsWith(".plist") ? LAUNCHD_PORT_RE : SYSTEMD_PORT_RE;
  const match = regex.exec(text);
  return match ? parseInt(match[1], 10) : null;
}

function unescapePlistText(value: string): string {
  return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** Extract user-set env vars from an existing unit file. Strips out the keys
 *  the generator manages itself (PORT/WEBMUX_PROJECT_DIR/PATH) so a re-parse
 *  → re-generate cycle stays idempotent and doesn't double-emit them. */
export function readEnvVarsFromUnit(filePath: string, platform: Platform): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  if (platform === "linux") {
    for (const match of text.matchAll(SYSTEMD_ENV_RE)) {
      const key = match[1];
      if (RESERVED_ENV_KEYS.has(key)) continue;
      out[key] = match[2];
    }
    return out;
  }
  const dict = LAUNCHD_ENV_DICT_RE.exec(text);
  if (!dict) return out;
  for (const match of dict[1].matchAll(LAUNCHD_ENV_ENTRY_RE)) {
    const key = unescapePlistText(match[1]);
    if (RESERVED_ENV_KEYS.has(key)) continue;
    out[key] = unescapePlistText(match[2]);
  }
  return out;
}

/** Reconstruct a ServiceConfig from an installed unit file. The serviceName
 *  is taken from the file basename (not re-derived) so the launchd Label /
 *  systemd unit name the OS is already tracking stays stable — only the
 *  regenerated *content* (paths, environment) reflects the current template.
 *  Returns null when the file is missing required fields. */
export function parseInstalledServiceConfig(
  filePath: string,
  platform: Platform,
  webmuxPath: string,
): ServiceConfig | null {
  const port = readPortFromUnit(filePath);
  if (port === null) return null;

  const fileBase = basename(filePath);
  const serviceName =
    platform === "linux"
      ? fileBase.replace(/\.service$/, "")
      : fileBase.replace(/^com\.webmux\./, "").replace(/\.plist$/, "");

  const envVars = readEnvVarsFromUnit(filePath, platform);

  return {
    platform,
    serviceName,
    webmuxPath,
    port,
    envVars,
  };
}

// ── Install/uninstall commands ──────────────────────────────────────────────

function installCommands(config: ServiceConfig): Command[] {
  if (config.platform === "linux") {
    return [
      ["systemctl", ["--user", "daemon-reload"]],
      ["systemctl", ["--user", "enable", "--now", config.serviceName]],
    ];
  }
  return [["launchctl", ["load", "-w", launchdPlistPath(config.serviceName)]]];
}

function uninstallCommands(config: ServiceConfig): Command[] {
  if (config.platform === "linux") {
    return [
      ["systemctl", ["--user", "stop", config.serviceName]],
      ["systemctl", ["--user", "disable", config.serviceName]],
    ];
  }
  return [["launchctl", ["unload", "-w", launchdPlistPath(config.serviceName)]]];
}

export function restartCommands(config: ServiceConfig): Command[] {
  if (config.platform === "linux") {
    return [["systemctl", ["--user", "restart", config.serviceName]]];
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return [["launchctl", ["kickstart", "-k", `gui/${uid}/com.webmux.${config.serviceName}`]]];
}

// ── Check if service exists ─────────────────────────────────────────────────

function isInstalled(config: ServiceConfig): boolean {
  return existsSync(serviceFilePath(config));
}

// ── Subcommands ─────────────────────────────────────────────────────────────

interface EnvVarResolution {
  envVars: Record<string, string>;
  /** Human-readable lines describing where each var came from, for logging. */
  notes: string[];
}

/** Build the final env-var set for the unit by merging, in order of
 *  precedence (later wins):
 *    1. env vars already in the installed unit (so reinstall preserves them)
 *    2. auto-picked from process.env (LINEAR_API_KEY etc.)
 *    3. explicit --env KEY=VAL from the CLI
 *  Notes capture every key added so the user sees what got baked in before
 *  confirming the install. */
export function resolveEnvVars(opts: {
  cliEnv: Record<string, string>;
  processEnv: Record<string, string | undefined>;
  existing: Record<string, string>;
  autoPickup: boolean;
}): EnvVarResolution {
  const envVars: Record<string, string> = { ...opts.existing };
  const notes: string[] = [];

  for (const key of Object.keys(opts.existing).sort()) {
    notes.push(`  ${key}  (kept from existing unit)`);
  }

  if (opts.autoPickup) {
    for (const key of AUTO_PICKUP_ENV_VARS) {
      const value = opts.processEnv[key];
      if (value === undefined || value === "") continue;
      const prior = envVars[key];
      envVars[key] = value;
      notes.push(
        prior === undefined
          ? `  ${key}  (auto-picked from shell environment)`
          : prior === value
            ? `  ${key}  (auto-pick matched existing value)`
            : `  ${key}  (auto-picked from shell environment, overrides existing)`,
      );
    }
  }

  for (const [key, value] of Object.entries(opts.cliEnv)) {
    const prior = envVars[key];
    envVars[key] = value;
    notes.push(prior === undefined ? `  ${key}  (from --env)` : `  ${key}  (from --env, overrides previous value)`);
  }

  return { envVars, notes };
}

export interface CliEnvParseResult {
  envVars: Record<string, string>;
  errors: string[];
}

/** Parse the `--env KEY=VAL` values. The split is anchored on the first `=`
 *  so values containing `=` (JWTs, base64) pass through intact. */
export function parseEnvCliArgs(values: string[]): CliEnvParseResult {
  const envVars: Record<string, string> = {};
  const errors: string[] = [];
  for (const raw of values) {
    const eq = raw.indexOf("=");
    if (eq <= 0) {
      errors.push(`--env expects KEY=VALUE (got: ${raw})`);
      continue;
    }
    const key = raw.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      errors.push(`--env key is not a valid identifier: ${key}`);
      continue;
    }
    if (RESERVED_ENV_KEYS.has(key)) {
      errors.push(`--env cannot set ${key} — it is managed by the service unit`);
      continue;
    }
    envVars[key] = raw.slice(eq + 1);
  }
  return { envVars, errors };
}

/** Replace secret-looking values in the preview output. Anything with a
 *  key suffix that smells secret (TOKEN/KEY/PASSWORD/SECRET) is shown as
 *  `••• (NN chars)` so the install note can be safely copy-pasted into a
 *  bug report without leaking credentials. */
function redactSecretsInUnit(content: string, envVars: Record<string, string>): string {
  let out = content;
  for (const [key, value] of Object.entries(envVars)) {
    if (!value) continue;
    if (!/(?:TOKEN|KEY|PASSWORD|SECRET)$/i.test(key)) continue;
    const masked = `••• (${value.length} chars)`;
    // Cheap whole-string replace — env values are unique enough in a unit
    // file that this won't collide with other content.
    out = out.split(value).join(masked);
  }
  return out;
}

export type ConfirmDecision = "proceed" | "prompt" | "abort-noninteractive";

/** Resolve how `service install` should confirm: `--yes` proceeds outright, an
 *  interactive shell prompts, and a non-interactive shell without `--yes` bails
 *  (the caller prints the plan + a `--yes` hint instead of hanging). */
export function resolveConfirmDecision(autoConfirm: boolean, interactive: boolean): ConfirmDecision {
  if (autoConfirm) return "proceed";
  if (!interactive) return "abort-noninteractive";
  return "prompt";
}

async function install(
  config: ServiceConfig,
  portExplicit: boolean,
  envVarNotes: string[],
  autoConfirm: boolean,
): Promise<number> {
  const filePath = serviceFilePath(config);
  const alreadyInstalled = isInstalled(config);

  // Pick the port for the unit. An explicit `--server` wins; otherwise, on
  // reinstall, reuse the existing unit's port so a bare re-run is idempotent;
  // otherwise the default. webmux is one service per machine — there's no
  // other-instance scan.
  const requestedPort = config.port;
  let chosenPort = requestedPort;
  let portNote: string | null = null;

  if (!portExplicit && alreadyInstalled) {
    const existingPort = readPortFromUnit(filePath);
    if (existingPort !== null && existingPort !== requestedPort) {
      chosenPort = existingPort;
      portNote = `Reusing port ${existingPort} from the existing service unit (pass --server to override).`;
    }
  }

  config = { ...config, port: chosenPort };
  const content = generateServiceFile(config);
  const commands = installCommands(config);

  // The service serves every project in projects.json, so if we're installing
  // from inside a webmux project, register it now — that repo then loads on the
  // service's next start like any other persisted project.
  const persistPath = cwdProjectToPersist();

  // Mask secret-shaped values in the preview so the dry-run note doesn't
  // splat tokens onto the terminal. The on-disk unit gets chmod 600 below.
  const displayContent = redactSecretsInUnit(content, config.envVars);

  p.note(
    [
      ...(alreadyInstalled ? ["Service is already installed — this will reinstall it.", ""] : []),
      `File: ${filePath}`,
      "",
      "Contents:",
      displayContent,
      "Commands to run:",
      ...commands.map((c) => `  $ ${formatCommand(c)}`),
      ...(persistPath ? ["", `Will also register this project: ${persistPath}`] : []),
    ].join("\n"),
    "Install service",
  );

  if (Object.keys(config.envVars).length > 0) {
    p.log.info(`Environment variables baked into the unit:\n${envVarNotes.join("\n")}`);
  }
  if (portNote) p.log.info(portNote);

  // Confirmation gate. `--yes` skips it; otherwise a TTY prompts and a non-TTY
  // (CI, pipe, service runner) prints the plan above and bails with a hint
  // rather than hanging on a confirm nobody can answer.
  const decision = resolveConfirmDecision(autoConfirm, isInteractive());
  if (decision === "abort-noninteractive") {
    throw new CommandUsageError(
      `Non-interactive environment — not ${alreadyInstalled ? "reinstalling" : "installing"}. ` +
        "Re-run with --yes to confirm and apply the plan above.",
    );
  }
  if (decision === "prompt") {
    const ok = await p.confirm({ message: alreadyInstalled ? "Reinstall?" : "Proceed?" });
    if (p.isCancel(ok) || !ok) {
      p.log.info("Aborted.");
      return 0;
    }
  }

  if (alreadyInstalled) {
    // Tear the old unit down only once we're committed to reinstalling.
    for (const cmd of uninstallCommands(config)) {
      runCommand(cmd);
    }
  }

  mkdirSync(filePath.substring(0, filePath.lastIndexOf("/")), { recursive: true });

  await Bun.write(filePath, content);
  if (Object.keys(config.envVars).length > 0) {
    try {
      chmodSync(filePath, 0o600);
    } catch (err: unknown) {
      p.log.warn(`Wrote ${filePath} but could not chmod 600: ${String(err)}`);
    }
  }
  p.log.success(`Wrote ${filePath}`);

  if (persistPath) {
    createProjectsRegistry().add({
      path: persistPath,
      name: detectProjectName(persistPath),
      addedAt: Date.now(),
    });
    p.log.success(`Registered project ${detectProjectName(persistPath)} (${persistPath})`);
  }

  for (const cmd of commands) {
    const result = runCommand(cmd);
    if (!result.success) throw commandFailure(cmd, result);
    p.log.success(`$ ${formatCommand(cmd)}`);
  }

  p.log.success("Service installed and started!");

  if (config.platform === "linux") {
    p.note(
      "To keep the service running after logout, run:\n  loginctl enable-linger $USER\n\n(May require admin privileges on some systems.)",
      "Tip",
    );
  }

  p.log.info(`Check status: webmux service status`);
  p.log.info(`View logs:    webmux service logs`);
  return 0;
}

function commandFailure(cmd: Command, result: RunResult): Error {
  return new Error(`Command failed: ${formatCommand(cmd)}\n${result.stderr.toString().trim()}`.trimEnd());
}

function requireInstalled(config: ServiceConfig): void {
  if (!isInstalled(config)) throw new NotFoundError("Service is not installed.");
}

async function uninstall(config: ServiceConfig, autoConfirm: boolean): Promise<number> {
  const filePath = serviceFilePath(config);
  requireInstalled(config);

  const commands = uninstallCommands(config);

  p.note(
    [`File to remove: ${filePath}`, "", "Commands to run:", ...commands.map((c) => `  $ ${formatCommand(c)}`)].join(
      "\n",
    ),
    "Uninstall service",
  );

  const decision = resolveConfirmDecision(autoConfirm, isInteractive());
  if (decision === "abort-noninteractive") {
    throw new CommandUsageError(
      "Non-interactive environment — not uninstalling. Re-run with --yes to confirm and apply the plan above.",
    );
  }
  if (decision === "prompt") {
    const ok = await p.confirm({ message: "Proceed?" });
    if (p.isCancel(ok) || !ok) {
      p.log.info("Aborted.");
      return 0;
    }
  }

  // Removal is best-effort on purpose: a failing systemctl/launchctl step must not stop the unit file removal.
  for (const cmd of commands) {
    const result = runCommand(cmd);
    if (!result.success) {
      p.log.warning(`Command failed: ${formatCommand(cmd)}\n${result.stderr.toString()}`);
    } else {
      p.log.success(`$ ${formatCommand(cmd)}`);
    }
  }

  unlinkSync(filePath);
  p.log.success(`Removed ${filePath}`);

  p.log.success("Service uninstalled.");
  return 0;
}

async function restart(config: ServiceConfig, force: boolean): Promise<number> {
  requireInstalled(config);
  await refuseRestartDuringChatTurns(readPortFromUnit(serviceFilePath(config)) ?? config.port, force);

  for (const cmd of restartCommands(config)) {
    const result = runCommand(cmd);
    if (!result.success) throw commandFailure(cmd, result);
  }
  p.log.success("Service restarted.");
  return 0;
}

export interface ServiceStatusJson {
  installed: true;
  running: boolean;
  /** The port pinned in the unit, null when it cannot be read. */
  port: number | null;
}

/** Exits 1 when the service manager reports the service as not running. */
function status(config: ServiceConfig, json: boolean): number {
  requireInstalled(config);

  const result =
    config.platform === "linux"
      ? run("systemctl", ["--user", "status", config.serviceName])
      : run("launchctl", ["list", `com.webmux.${config.serviceName}`]);
  if (json) {
    const statusJson: ServiceStatusJson = {
      installed: true,
      running: result.success,
      port: readPortFromUnit(serviceFilePath(config)),
    };
    console.log(formatJson(statusJson));
  } else {
    printRunResult(result);
  }
  return result.success ? 0 : 1;
}

async function logs(config: ServiceConfig): Promise<number> {
  requireInstalled(config);

  let proc: ReturnType<typeof Bun.spawn>;
  if (config.platform === "linux") {
    proc = Bun.spawn(["journalctl", "--user", "-u", config.serviceName, "-f", "--no-pager"], {
      stdout: "inherit",
      stderr: "inherit",
    });
  } else {
    const logPath = join(homedir(), "Library", "Logs", `webmux-${config.serviceName}.log`);
    if (!existsSync(logPath)) throw new NotFoundError(`Log file not found: ${logPath}`);
    proc = Bun.spawn(["tail", "-f", logPath], {
      stdout: "inherit",
      stderr: "inherit",
    });
  }
  process.on("SIGINT", () => proc.kill());
  return await proc.exited;
}

// ── Main ────────────────────────────────────────────────────────────────────

export interface ParsedServiceCommand {
  action: string;
  /** The `--server` value, null when omitted. */
  port: number | null;
  autoPickup: boolean;
  autoConfirm: boolean;
  /** restart: go on even while chat turns are in flight. */
  force: boolean;
  cliEnv: Record<string, string>;
}

export function parseServiceArgs(args: string[]): ParsedServiceCommand | null {
  const parsed = parseCommandArgs("service", args);
  if (!parsed) return null;
  const action = requireSubcommand("service", parsed);
  if (parsed.positionals[1]) throw new CommandUsageError(`Unexpected argument: ${parsed.positionals[1]}`);

  const rawPort = parsed.string("server");
  const port = rawPort === undefined ? null : parseInt(rawPort, 10);
  if (Number.isNaN(port)) throw new CommandUsageError("--server requires a numeric value");

  const cliEnv = parseEnvCliArgs(parsed.strings("env"));
  if (cliEnv.errors.length > 0) throw new CommandUsageError(cliEnv.errors.join("; "));

  return {
    action,
    port,
    autoPickup: !parsed.flag("no-auto-env"),
    autoConfirm: parsed.flag("yes"),
    force: parsed.flag("force"),
    cliEnv: cliEnv.envVars,
  };
}

async function runService(parsed: ParsedServiceCommand, json: boolean): Promise<number> {
  if (json && parsed.action !== "status")
    throw new CommandUsageError(`webmux service ${parsed.action} has no JSON output`);
  const platform = getPlatform();
  if (!platform) {
    throw new Error(`Unsupported platform: ${process.platform}. Only linux and macOS are supported.`);
  }

  const serviceManager = platform === "linux" ? "systemctl" : "launchctl";
  if (!run("which", [serviceManager]).success) {
    throw new Error(`${serviceManager} not found. Cannot manage services on this system.`);
  }

  const webmuxPath = resolveWebmuxPath();
  if (!webmuxPath) throw new Error("Could not find webmux in PATH.");

  // One multi-project service per machine, under a fixed name.
  const serviceName = "webmux";

  let envVars: Record<string, string> = {};
  let envVarNotes: string[] = [];
  if (parsed.action === "install") {
    if (!printDependencyReport(checkDependencies())) return EXIT_CODES.failed;
    const existing = isInstalledAt(platform, serviceName)
      ? readEnvVarsFromUnit(
          platform === "linux" ? systemdUnitPath(serviceName) : launchdPlistPath(serviceName),
          platform,
        )
      : {};
    const resolved = resolveEnvVars({
      cliEnv: parsed.cliEnv,
      processEnv: process.env,
      existing,
      autoPickup: parsed.autoPickup,
    });
    envVars = resolved.envVars;
    envVarNotes = resolved.notes;
  }

  const config: ServiceConfig = {
    platform,
    serviceName,
    webmuxPath,
    port: parsed.port ?? parseInt(process.env.WEBMUX_PORT || "5111", 10),
    envVars,
  };

  switch (parsed.action) {
    case "install":
      return await install(config, parsed.port !== null, envVarNotes, parsed.autoConfirm);
    case "uninstall":
      return await uninstall(config, parsed.autoConfirm);
    case "restart":
      return await restart(config, parsed.force);
    case "status":
      return status(config, json);
    case "logs":
      return await logs(config);
    default:
      throw new CommandUsageError(`Unknown service subcommand: ${parsed.action}`);
  }
}

export default async function service(args: string[], json = false): Promise<number> {
  try {
    const parsed = parseServiceArgs(args);
    if (!parsed) {
      console.log(formatCommandHelp("service", json));
      return 0;
    }
    return await runService(parsed, json);
  } catch (error) {
    return reportError(error, { command: "service", json });
  }
}

function isInstalledAt(platform: Platform, serviceName: string): boolean {
  const path = platform === "linux" ? systemdUnitPath(serviceName) : launchdPlistPath(serviceName);
  return existsSync(path);
}
