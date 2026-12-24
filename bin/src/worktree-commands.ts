import * as p from "@clack/prompts";
import {
  createHubApi,
  createProjectApi,
  formatWorktreeLink,
  JiraIssueKeySchema,
  type AgentChatSendMode,
  type AgentMode,
  type CreateWorktreeRequest,
  type ProjectApi,
  type ProjectSummary,
  type ProjectWorktreeSnapshot,
  type PruneWorktreesResponse,
  type SendWorktreePromptResponse,
  type TmuxTarget,
  type WorktreeArtifact,
  type WorktreeCreationPhase,
  type WorktreePane,
  type WorktreePortListResponse,
} from "@webmux/api-contract";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  parseCommandArgs,
  parseEnvOverrides,
  parseNoArgCommand,
  requireSubcommand,
  type ParsedCommandArgs,
  type WorktreeCommandName,
} from "./commands";
import { reportError } from "./errors";
import { formatCommandHelp } from "./help";
import { formatJson, formatRow, formatTable, infoSink, type Cell } from "./output";
import { isInteractive as isStdinInteractive, readProcessStdin, resolveStdinValues, type StdinReader } from "./stdin";
import {
  CommandUsageError,
  findWorktree,
  findWorktreeById,
  formatServerError,
  isConnectionError,
  NotFoundError,
  resolveServedProjectPrefix,
  run,
  serverOrigin,
  waitForWorktree,
  watchWorktreeCreation,
  withServerConnection,
} from "./shared";
import type { AgentId } from "../../backend/src/domain/config";
import { isValidWorktreeName } from "../../backend/src/domain/policies";
import { isValidPortLabel } from "../../backend/src/domain/port-registrations";

/** The worktree a `webmux port` / `webmux artifact` call targets: a `--worktree` branch (or the current git branch),
 *  or the agent pane's `$WEBMUX_WORKTREE_ID`. Resolved to an id before calling the server. */
export type WorktreeTarget = { kind: "branch"; name: string } | { kind: "id"; id: string };

const PHASE_LABELS: Record<WorktreeCreationPhase, string> = {
  naming_branch: "Naming branch",
  creating_worktree: "Creating worktree",
  running_post_create_hook: "Running post-create hook",
  preparing_runtime: "Preparing runtime",
  starting_session: "Starting session",
  reconciling: "Reconciling",
};

/** How long `add` keeps following a creation after losing its request's connection. */
const CREATION_FOLLOW_TIMEOUT_MS = 10 * 60_000;

/** Commands that take only a `<branch>`. */
type BranchSubcommand = "show" | "open" | "close" | "remove";

export type WorktreeSubcommand = WorktreeCommandName;

interface WorktreeCommandContext {
  command: WorktreeSubcommand;
  args: string[];
  projectDir: string;
  port: number;
  /** Print the result as one JSON object on stdout; progress and notices go to stderr. */
  json?: boolean;
}

interface WorktreeCommandDependencies {
  stdout?: (message: string) => void;
  stderr?: (message: string) => void;
  switchToTmuxWindow?: (target: TmuxTarget) => void;
  /** Whether stdin can answer a confirmation prompt. Defaults to `process.stdin.isTTY`. */
  isInteractive?: () => boolean;
  confirmPrune?: (worktreeCount: number) => Promise<boolean>;
  /** Resolve the served project's prefix for server-backed commands.
   *  Injectable so tests can exercise the HTTP shape without a live server. */
  resolveServedProject?: (port: number, projectDir: string) => Promise<string>;
  /** Worktree `port` and `artifact` target when `--worktree` is omitted. Defaults to the agent's
   *  `$WEBMUX_WORKTREE_ID`, else the current git branch of `projectDir`. */
  resolveDefaultWorktreeTarget?: (projectDir: string) => WorktreeTarget | null;
  /** Directory `artifact` paths are resolved against. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Reads stdin for a free-text option given as `-`. Defaults to the process's stdin. */
  readStdin?: StdinReader;
  /** How often `add` polls the creation progress. */
  creationPollIntervalMs?: number;
}

function parseAgent(value: string): AgentId {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new CommandUsageError("Agent id cannot be empty");
  }
  return trimmed;
}

/** `--focus` / `--no-focus`, falling back to `defaultFocus` when neither is given. */
function parseFocus(parsed: ParsedCommandArgs, defaultFocus: boolean): boolean {
  const focus = parsed.flag("focus");
  const noFocus = parsed.flag("no-focus");
  if (focus && noFocus) throw new CommandUsageError("--focus and --no-focus cannot be used together");
  return focus ? true : noFocus ? false : defaultFocus;
}

function parseAgentMode(value: string): AgentMode {
  if (value === "chat" || value === "terminal") return value;
  throw new CommandUsageError(`Invalid mode: ${value} (use chat or terminal)`);
}

/** `--model <model>` for the one agent, or `--model <agent>=<model>` once per agent. */
function parseModels(values: string[]): Pick<CreateWorktreeRequest, "model" | "models"> {
  if (values.length === 0) return {};
  const [first] = values;
  if (values.length === 1 && first && !first.includes("=")) return { model: first };
  const models: Record<AgentId, string> = {};
  for (const value of values) {
    const separatorIndex = value.indexOf("=");
    const agent = value.slice(0, separatorIndex).trim();
    const model = value.slice(separatorIndex + 1).trim();
    if (separatorIndex <= 0 || !agent || !model) {
      throw new CommandUsageError("--model takes <model>, or <agent>=<model> once per agent");
    }
    models[agent] = model;
  }
  return { models };
}

export interface ParsedAddCommand {
  input: CreateWorktreeRequest;
  focus: boolean;
}

export function parseAddCommandArgs(args: string[]): ParsedAddCommand | null {
  const parsed = parseCommandArgs("add", args);
  if (!parsed) return null;

  const input: CreateWorktreeRequest = {};
  const [branch, extra] = parsed.positionals;
  if (extra) throw new CommandUsageError(`Unexpected argument: ${extra}`);
  if (branch) input.branch = branch;

  if (parsed.flag("existing")) input.mode = "existing";
  const profile = parsed.string("profile");
  if (profile !== undefined) input.profile = profile;
  const baseBranch = parsed.string("base");
  if (baseBranch !== undefined) input.baseBranch = baseBranch;
  const prompt = parsed.string("prompt");
  if (prompt !== undefined) input.prompt = prompt;

  const agents = parsed.strings("agent").map(parseAgent);
  if (agents.length > 0) input.agents = agents;
  Object.assign(input, parseModels(parsed.strings("model")));
  const agentMode = parsed.string("mode");
  if (agentMode !== undefined) input.agentMode = parseAgentMode(agentMode);

  const envOverrides = parseEnvOverrides(parsed.strings("env"));
  if (Object.keys(envOverrides).length > 0) input.envOverrides = envOverrides;

  const fromLinear = parsed.string("from-linear")?.trim();
  if (fromLinear !== undefined) {
    if (!/^[A-Z]+-\d+$/.test(fromLinear)) {
      throw new CommandUsageError(`--from-linear expects an issue id like ENG-123 (got "${fromLinear}")`);
    }
    input.fromLinear = { issueId: fromLinear };
  }

  const fromJira = parsed.string("from-jira")?.trim();
  if (fromJira !== undefined) {
    if (fromLinear !== undefined) throw new CommandUsageError("--from-jira and --from-linear cannot be used together");
    const issueKey = fromJira.toUpperCase();
    if (!JiraIssueKeySchema.safeParse(issueKey).success) {
      throw new CommandUsageError(`--from-jira expects a ticket key like ENG-123 (got "${fromJira}")`);
    }
    input.fromJira = { issueKey };
  }

  return { input, focus: parseFocus(parsed, false) };
}

/** `--worktree <worktree>` wins over the default target; shared by `port` and `artifact`. */
function pickWorktreeTarget(branch: string | undefined, defaultTarget: WorktreeTarget | null): WorktreeTarget {
  const target: WorktreeTarget | null = branch !== undefined ? { kind: "branch", name: branch } : defaultTarget;
  if (!target) {
    throw new CommandUsageError("Could not tell which worktree this is; pass --worktree <worktree>");
  }
  if (target.kind === "branch" && !isValidWorktreeName(target.name))
    throw new CommandUsageError("Invalid worktree name");
  return target;
}

/** Rejects an option that the chosen subcommand does not take, e.g. `port ls --keep`. */
function rejectOptions(parsed: ParsedCommandArgs, subcommand: string, names: string[]): void {
  const given = names.find((name) => parsed.flag(name));
  if (given) throw new CommandUsageError(`The "${subcommand}" subcommand does not take --${given}`);
}

/** The single positional after the subcommand, named for the usage error when missing. */
function requireSubcommandArgument(parsed: ParsedCommandArgs, argument: string): string {
  const [, first, extra] = parsed.positionals;
  if (extra) throw new CommandUsageError(`Unexpected argument: ${extra}`);
  if (!first) throw new CommandUsageError(`Missing required argument: ${argument}`);
  return first;
}

/** For subcommands that take no positional after the subcommand. */
function rejectSubcommandArgument(parsed: ParsedCommandArgs): void {
  const [, first] = parsed.positionals;
  if (first) throw new CommandUsageError(`Unexpected argument: ${first}`);
}

export type ParsedPortCommand =
  | { action: "get"; target: WorktreeTarget; label: string; port?: number; keep?: true }
  | { action: "list"; target: WorktreeTarget }
  | { action: "remove"; target: WorktreeTarget; label: string };

export function parsePortCommandArgs(args: string[], defaultTarget: WorktreeTarget | null): ParsedPortCommand | null {
  const parsed = parseCommandArgs("port", args);
  if (!parsed) return null;
  const subcommand = requireSubcommand("port", parsed);
  const target = pickWorktreeTarget(parsed.string("worktree"), defaultTarget);

  if (subcommand === "ls") {
    rejectOptions(parsed, subcommand, ["port", "keep"]);
    rejectSubcommandArgument(parsed);
    return { action: "list", target };
  }

  const label = requireSubcommandArgument(parsed, "<label>");
  if (!isValidPortLabel(label)) {
    throw new CommandUsageError(`Invalid label: ${label} (use lowercase letters, digits, - or _)`);
  }
  if (subcommand === "rm") {
    rejectOptions(parsed, subcommand, ["port", "keep"]);
    return { action: "remove", target, label };
  }

  const rawPort = parsed.string("port");
  let port: number | undefined;
  if (rawPort !== undefined) {
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new CommandUsageError(`Invalid port: ${rawPort}`);
    }
  }
  return {
    action: "get",
    target,
    label,
    ...(port !== undefined ? { port } : {}),
    ...(parsed.flag("keep") ? { keep: true as const } : {}),
  };
}

export type ParsedPaneCommand =
  | { action: "add"; target: WorktreeTarget; label: string; command: string }
  | { action: "list"; target: WorktreeTarget }
  | { action: "read"; target: WorktreeTarget; label: string; lines?: number }
  | { action: "remove"; target: WorktreeTarget; label: string };

/** Everything after the first `--` is the command of `pane add`, joined with spaces for `sh -c`. */
export function parsePaneCommandArgs(args: string[], defaultTarget: WorktreeTarget | null): ParsedPaneCommand | null {
  const separator = args.indexOf("--");
  const parsed = parseCommandArgs("pane", separator === -1 ? args : args.slice(0, separator));
  if (!parsed) return null;
  const subcommand = requireSubcommand("pane", parsed);
  const target = pickWorktreeTarget(parsed.string("worktree"), defaultTarget);
  if (subcommand !== "read") rejectOptions(parsed, subcommand, ["lines"]);
  if (subcommand !== "add" && separator !== -1) {
    throw new CommandUsageError(`The "${subcommand}" subcommand does not take a command`);
  }

  if (subcommand === "ls") {
    rejectSubcommandArgument(parsed);
    return { action: "list", target };
  }

  const label = requireSubcommandArgument(parsed, "<label>");
  if (!isValidPortLabel(label)) {
    throw new CommandUsageError(`Invalid label: ${label} (use lowercase letters, digits, - or _)`);
  }
  if (subcommand === "rm") return { action: "remove", target, label };
  if (subcommand === "read") {
    const rawLines = parsed.string("lines");
    if (rawLines === undefined) return { action: "read", target, label };
    const lines = Number(rawLines);
    if (!Number.isInteger(lines) || lines < 1) throw new CommandUsageError(`Invalid line count: ${rawLines}`);
    return { action: "read", target, label, lines };
  }

  const command = separator === -1 ? "" : args.slice(separator + 1).join(" ");
  if (!command.trim()) throw new CommandUsageError("Missing command: webmux pane add <label> -- <command>...");
  return { action: "add", target, label, command };
}

export type ParsedArtifactCommand =
  | { action: "add"; target: WorktreeTarget; path: string; title?: string }
  | { action: "list"; target: WorktreeTarget }
  | { action: "remove"; target: WorktreeTarget; arg: string };

/** `<path>` is resolved against `cwd` (the caller's shell directory) so the server gets an absolute path. */
export function parseArtifactCommandArgs(
  args: string[],
  defaultTarget: WorktreeTarget | null,
  cwd: string,
): ParsedArtifactCommand | null {
  const parsed = parseCommandArgs("artifact", args);
  if (!parsed) return null;
  const subcommand = requireSubcommand("artifact", parsed);
  const target = pickWorktreeTarget(parsed.string("worktree"), defaultTarget);

  if (subcommand === "ls") {
    rejectOptions(parsed, subcommand, ["title"]);
    rejectSubcommandArgument(parsed);
    return { action: "list", target };
  }
  if (subcommand === "rm") {
    rejectOptions(parsed, subcommand, ["title"]);
    return { action: "remove", target, arg: requireSubcommandArgument(parsed, "<id|path>") };
  }

  const title = parsed.string("title");
  return {
    action: "add",
    target,
    path: resolve(cwd, requireSubcommandArgument(parsed, "<path>")),
    ...(title !== undefined ? { title } : {}),
  };
}

/** Finds the artifact `rm <arg>` refers to: by id or by path (realpath, as the server stores it). Both matching different artifacts is ambiguous. */
export function findArtifactByIdOrPath<T extends { id: string; path: string }>(
  artifacts: T[],
  arg: string,
  cwd: string,
): T | undefined {
  const byId = artifacts.find((artifact) => artifact.id === arg);
  const resolved = resolve(cwd, arg);
  let real = resolved;
  try {
    real = realpathSync(resolved);
  } catch {
    // The file is gone: canonicalize its directory, else match on the path as typed.
    try {
      real = join(realpathSync(dirname(resolved)), basename(resolved));
    } catch {
      // Directory gone too.
    }
  }
  const byPath = artifacts.find((artifact) => artifact.path === real);
  if (byId && byPath && byId.id !== byPath.id) {
    throw new CommandUsageError(
      `Ambiguous: "${arg}" is artifact ${byId.id} and the path of artifact ${byPath.id}; pass the id or ./${arg}`,
    );
  }
  return byId ?? byPath;
}

/** The worktree `webmux port` / `webmux artifact` targets without `--worktree`. An agent pane's
 *  `$WEBMUX_WORKTREE_ID` wins: unlike `$WEBMUX_BRANCH` it stays valid after the
 *  worktree checks out another branch. Elsewhere, the current git branch. */
function defaultResolveWorktreeTarget(projectDir: string): WorktreeTarget | null {
  if (Bun.env.WEBMUX_WORKTREE_ID) return { kind: "id", id: Bun.env.WEBMUX_WORKTREE_ID };
  const result = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: projectDir });
  const branch = result.success ? result.stdout.toString().trim() : "";
  return branch && branch !== "HEAD" ? { kind: "branch", name: branch } : null;
}

/** A worktree reference (branch name or worktree id) that must be present and valid. */
function requireBranch(branch: string | undefined): string {
  if (!branch) {
    throw new CommandUsageError("Missing required argument: <worktree>");
  }
  if (!isValidWorktreeName(branch)) {
    throw new CommandUsageError("Invalid worktree name");
  }
  return branch;
}

function parseBranchCommand(
  args: string[],
  command: BranchSubcommand,
): { branch: string; options: ParsedCommandArgs } | null {
  const options = parseCommandArgs(command, args);
  if (!options) return null;
  return { branch: parseWorktreeArgument(options), options };
}

export function parseBranchCommandArgs(args: string[], command: BranchSubcommand): string | null {
  return parseBranchCommand(args, command)?.branch ?? null;
}

export interface ParsedSendCommand {
  branch: string;
  text: string;
  preamble?: string;
  /** Chat mode, while a turn runs; absent lets the server pick. */
  mode?: AgentChatSendMode;
}

export interface ParsedModeCommand {
  branch: string;
  /** The mode to switch to; absent to print the current one. */
  mode?: AgentMode;
  interrupt: boolean;
}

export interface ParsedLabelCommand {
  branch: string;
  label: string | null;
}

export interface ParsedListCommand {
  search: string;
  allProjects: boolean;
}

/** The single `<worktree>` positional of a command that takes nothing else. */
function parseWorktreeArgument(parsed: ParsedCommandArgs): string {
  const [branch, extra] = parsed.positionals;
  if (extra) throw new CommandUsageError(`Unexpected argument: ${extra}`);
  return requireBranch(branch);
}

/** The value of a free-text option that may be given once; `-` stays as is until stdin is read. */
function singleText(parsed: ParsedCommandArgs, option: string): string | undefined {
  if (parsed.strings(option).length > 1) throw new CommandUsageError(`Cannot use --${option} more than once`);
  return parsed.string(option);
}

function requireText(option: string, value: string | undefined): string {
  if (value === undefined) throw new CommandUsageError(`Missing required option: --${option}`);
  if (!value.trim()) throw new CommandUsageError(`--${option} cannot be empty`);
  return value;
}

export function parseLabelCommandArgs(args: string[]): ParsedLabelCommand | null {
  const parsed = parseCommandArgs("label", args);
  if (!parsed) return null;

  const branch = parseWorktreeArgument(parsed);
  const text = singleText(parsed, "text");
  if (parsed.flag("clear")) {
    if (text !== undefined) throw new CommandUsageError("Cannot use --clear with --text");
    return { branch, label: null };
  }
  if (text === undefined) throw new CommandUsageError("Missing required option: --text or --clear");
  return { branch, label: requireText("text", text) };
}

export function parseSendCommandArgs(args: string[]): ParsedSendCommand | null {
  const parsed = parseCommandArgs("send", args);
  if (!parsed) return null;

  const branch = parseWorktreeArgument(parsed);
  const steer = parsed.flag("steer");
  const queue = parsed.flag("queue");
  if (steer && queue) throw new CommandUsageError("Cannot use --steer with --queue");
  return {
    branch,
    text: requireText("prompt", singleText(parsed, "prompt")),
    preamble: singleText(parsed, "preamble"),
    ...(steer ? { mode: "steer" as const } : queue ? { mode: "queue" as const } : {}),
  };
}

export function formatSendDelivery(branch: string, delivery: SendWorktreePromptResponse["delivery"]): string {
  switch (delivery) {
    case "steered":
      return `Steered prompt into the running turn of ${branch}`;
    case "queued":
      return `Queued prompt for ${branch}: it is sent when the running turn ends`;
    default:
      return `Sent prompt to ${branch}`;
  }
}

export function parseModeCommandArgs(args: string[]): ParsedModeCommand | null {
  const parsed = parseCommandArgs("mode", args);
  if (!parsed) return null;
  const [branch, mode, extra] = parsed.positionals;
  if (extra) throw new CommandUsageError(`Unexpected argument: ${extra}`);
  const interrupt = parsed.flag("interrupt");
  if (mode === undefined) {
    if (interrupt) throw new CommandUsageError("--interrupt needs a mode to switch to");
    return { branch: requireBranch(branch), interrupt };
  }
  return { branch: requireBranch(branch), mode: parseAgentMode(mode), interrupt };
}

export function parseListCommandArgs(args: string[]): ParsedListCommand | null {
  const parsed = parseCommandArgs("list", args);
  if (!parsed) return null;
  const [unexpected] = parsed.positionals;
  if (unexpected) throw new CommandUsageError(`Unexpected argument: ${unexpected}`);
  return { search: parsed.string("search") ?? "", allProjects: parsed.flag("all-projects") };
}

async function defaultConfirmPrune(worktreeCount: number): Promise<boolean> {
  const response = await p.confirm({
    message: `Prune ${worktreeCount} closed worktree${worktreeCount === 1 ? "" : "s"}? This action cannot be undone.`,
    initialValue: false,
  });
  return !p.isCancel(response) && response;
}

function defaultSwitchToTmuxWindow({ session, windowTarget }: TmuxTarget): void {
  const selectResult = Bun.spawnSync(["tmux", "select-window", "-t", windowTarget], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (selectResult.exitCode !== 0) return;

  if (Bun.env.TMUX) {
    const result = Bun.spawnSync(["tmux", "switch-client", "-t", session], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      console.error(`Warning: failed to switch tmux client to ${session}`);
    }
  } else if (process.stdout.isTTY && process.stdin.isTTY) {
    const result = Bun.spawnSync(["tmux", "attach-session", "-t", session], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    if (result.exitCode !== 0) {
      console.error(`Warning: failed to attach to tmux session ${session}`);
    }
  }
}

function matchesListSearch(worktree: ProjectWorktreeSnapshot, query: string): boolean {
  const searchText = [
    worktree.label ?? "",
    worktree.branch,
    worktree.baseBranch ?? "",
    worktree.profile ?? "",
    worktree.agentName ?? "",
    worktree.jiraIssue?.key ?? "",
  ].join(" ");
  return query.length === 0 || searchText.toLowerCase().includes(query.toLowerCase());
}

/** The worktrees `list` shows: every one, archived included, that matches the search. */
export function selectWorktrees(
  worktrees: ProjectWorktreeSnapshot[],
  options: ParsedListCommand,
): ProjectWorktreeSnapshot[] {
  const query = options.search.trim();
  return worktrees.filter((worktree) => matchesListSearch(worktree, query));
}

/** What `list` says about an empty result, on stderr so stdout keeps only the table. */
export function listNotices(totalCount: number, shownCount: number, options: ParsedListCommand): string[] {
  if (shownCount > 0) return [];
  const query = options.search.trim();
  return [totalCount > 0 && query ? `No worktrees found for "${query}".` : "No worktrees found."];
}

export const WORKTREE_COLUMNS = ["branch", "id", "label", "status", "mux", "archived", "profile", "agentName"] as const;

/** The agent status, or "waiting for approval" while a chat-mode agent waits for an approval or an answer. */
export function formatWorktreeStatus(worktree: ProjectWorktreeSnapshot): string {
  return worktree.agentWaiting ? "waiting for approval" : worktree.status;
}

function worktreeCells(worktree: ProjectWorktreeSnapshot): Cell[] {
  return [
    worktree.branch,
    worktree.id,
    worktree.label,
    formatWorktreeStatus(worktree),
    worktree.mux,
    worktree.archived,
    worktree.profile,
    worktree.agentName,
  ];
}

export function formatWorktreeTable(worktrees: ProjectWorktreeSnapshot[]): string[] {
  return formatTable(WORKTREE_COLUMNS, worktrees.map(worktreeCells));
}

/** One project of `list --all-projects`; `error` is set (and `worktrees` empty) when its listing failed. */
export interface ProjectWorktreeListing {
  prefix: string;
  name: string;
  path: string;
  worktrees: ProjectWorktreeSnapshot[];
  error?: string;
}

export function formatAllProjectsTable(projects: ProjectWorktreeListing[]): string[] {
  return formatTable(
    ["project", ...WORKTREE_COLUMNS],
    projects.flatMap((project) => project.worktrees.map((worktree) => [project.prefix, ...worktreeCells(worktree)])),
  );
}

/** `show`: the snapshot with its registered ports and artifacts. */
export type WorktreeDetails = ProjectWorktreeSnapshot & {
  ports: WorktreePortListResponse["ports"];
  artifacts: WorktreeArtifact[];
};

/** `show` as text: one `key<TAB>value` line per field, then one line per entry of each list. */
export function formatWorktreeDetails(details: WorktreeDetails): string[] {
  const rows: Cell[][] = [
    ["id", details.id],
    ["branch", details.branch],
    ["label", details.label],
    ["status", formatWorktreeStatus(details)],
    ["mux", details.mux],
    ["path", details.path],
    ["baseBranch", details.baseBranch],
    ["profile", details.profile],
    ["agentName", details.agentName],
    ["agentMode", details.agentMode],
    ["dirty", details.dirty],
    ["unpushed", details.unpushed],
    ["archived", details.archived],
    ...details.prs.map((pr) => ["prs", pr.number, pr.state, pr.url]),
    ...details.prs.flatMap((pr) =>
      [...(pr.stack?.layers ?? [])]
        .reverse()
        .map((layer) => ["stack", layer.number, layer.state, layer.branch, layer.url]),
    ),
    ...details.services.map((service) => ["services", service.name, service.port, service.running]),
    ...details.ports.map((entry) => ["ports", entry.label, entry.port, entry.keep, entry.running]),
    ...details.artifacts.map((artifact) => ["artifacts", ...artifactRow(artifact)]),
  ];
  return rows.map(formatRow);
}

export const PORT_COLUMNS = ["label", "port", "keep", "running"] as const;

export function formatPortTable(ports: WorktreePortListResponse["ports"]): string[] {
  return formatTable(
    PORT_COLUMNS,
    ports.map((entry) => [entry.label, entry.port, entry.keep, entry.running]),
  );
}

export const PANE_COLUMNS = ["label", "status", "source", "command"] as const;

/** `running`, `exited (<code>)`, or `exited` when a signal ended the command. */
export function formatPaneStatus(pane: WorktreePane): string {
  if (pane.running) return "running";
  return pane.exitCode === null ? "exited" : `exited (${pane.exitCode})`;
}

export function formatPaneTable(panes: WorktreePane[]): string[] {
  return formatTable(
    PANE_COLUMNS,
    panes.map((pane) => [pane.label, formatPaneStatus(pane), pane.source, pane.command]),
  );
}

export const ARTIFACT_COLUMNS = ["id", "kind", "title", "path", "exists", "url"] as const;

function artifactRow(artifact: WorktreeArtifact): (string | boolean)[] {
  return [artifact.id, artifact.kind, artifact.title, artifact.path, artifact.exists, artifact.url];
}

export function formatArtifactTable(artifacts: WorktreeArtifact[]): string[] {
  return formatTable(ARTIFACT_COLUMNS, artifacts.map(artifactRow));
}

/** Every served project with its filtered worktrees. A project whose listing failed carries the error. */
async function listAllProjects(port: number, options: ParsedListCommand): Promise<ProjectWorktreeListing[]> {
  const origin = serverOrigin(port);
  const { projects } = await withServerConnection(port, () => createHubApi({ origin }).fetchProjects());
  const listings = await Promise.allSettled(
    projects.map((project) => createProjectApi(project.prefix, { origin }).fetchWorktrees()),
  );
  return projects.map((project: ProjectSummary, index): ProjectWorktreeListing => {
    const base = { prefix: project.prefix, name: project.name, path: project.path };
    const listing = listings[index];
    if (listing.status === "rejected")
      return { ...base, worktrees: [], error: formatServerError(listing.reason, port) };
    return { ...base, worktrees: selectWorktrees(listing.value.worktrees, options) };
  });
}

export async function runWorktreeCommand(
  context: WorktreeCommandContext,
  deps: WorktreeCommandDependencies = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((message: string) => console.log(message));
  const stderr = deps.stderr ?? ((message: string) => console.error(message));
  const json = context.json ?? false;
  const info = infoSink(json, stdout, stderr);
  const printJson = (value: unknown): void => stdout(formatJson(value));
  const resolveServedProject = deps.resolveServedProject ?? resolveServedProjectPrefix;
  const withProjectApi = async <T>(fn: (api: ProjectApi, prefix: string) => Promise<T>): Promise<T> => {
    const prefix = await withServerConnection(context.port, () =>
      resolveServedProject(context.port, context.projectDir),
    );
    const api = createProjectApi(prefix, { origin: serverOrigin(context.port) });
    return await withServerConnection(context.port, () => fn(api, prefix));
  };
  const withWorktree = <T>(
    branch: string,
    fn: (api: ProjectApi, worktree: ProjectWorktreeSnapshot) => Promise<T>,
  ): Promise<T> => withProjectApi(async (api) => fn(api, await findWorktree(api, branch)));
  const resolveTargetId = async (api: ProjectApi, target: WorktreeTarget): Promise<string> =>
    target.kind === "id" ? target.id : (await findWorktree(api, target.name)).id;
  const readStdin = deps.readStdin ?? readProcessStdin;
  const switchToTmuxWindow = deps.switchToTmuxWindow ?? defaultSwitchToTmuxWindow;
  const confirmPrune = deps.confirmPrune ?? defaultConfirmPrune;
  const isInteractive = deps.isInteractive ?? isStdinInteractive;

  try {
    if (context.command === "add") {
      const parsed = parseAddCommandArgs(context.args);
      if (!parsed) {
        stdout(formatCommandHelp("add", json));
        return 0;
      }

      if (parsed.input.prompt !== undefined) {
        parsed.input.prompt = (await resolveStdinValues({ prompt: parsed.input.prompt }, readStdin)).prompt;
      }
      // With --from-jira progress is on stderr even without --json, so stdout only names the worktrees.
      const progress = parsed.input.fromJira ? stderr : info;
      if (parsed.input.fromLinear) info(`Resolving Linear issue ${parsed.input.fromLinear.issueId}...`);
      if (parsed.input.fromJira) progress(`Resolving Jira ticket ${parsed.input.fromJira.issueKey}...`);
      const created = await withProjectApi(
        async (api): Promise<{ ids: string[]; branches: string[]; tmux: TmuxTarget | null }> => {
          const worktreeId = crypto.randomUUID();
          try {
            const result = await watchWorktreeCreation(
              api,
              worktreeId,
              api.createWorktree({ body: { ...parsed.input, worktreeId } }),
              (phase) => progress(PHASE_LABELS[phase]),
              deps.creationPollIntervalMs,
            );
            return {
              ids: result.worktrees.map((worktree) => worktree.worktreeId),
              branches: result.worktrees.map(({ branch }) => branch),
              tmux: result.worktrees[0].tmux,
            };
          } catch (error) {
            // A creation outlasting the server's idle timeout drops the request while the server keeps creating:
            // follow it through the project snapshot instead of reporting a failure.
            if (!(error instanceof Error && isConnectionError(error))) throw error;
            progress("Lost the connection to the server; waiting for the worktree to finish creating...");
            const worktree = await waitForWorktree(
              api,
              worktreeId,
              // A chat-mode worktree has no window until it has a pane.
              ({ worktree }) =>
                worktree && worktree.creation === null && (worktree.mux || worktree.agentMode === "chat")
                  ? worktree
                  : null,
              { intervalMs: deps.creationPollIntervalMs ?? 1000, timeoutMs: CREATION_FOLLOW_TIMEOUT_MS },
            );
            if (!worktree) throw error;
            return { ids: [worktree.id], branches: [worktree.branch], tmux: null };
          }
        },
      );
      if (json) {
        const { worktrees } = await withProjectApi((api) => api.fetchWorktrees());
        printJson({ worktrees: created.ids.flatMap((id) => worktrees.filter((worktree) => worktree.id === id)) });
      } else {
        for (const branch of created.branches) stdout(`Created worktree ${branch}`);
      }
      if (parsed.focus) {
        if (created.tmux) switchToTmuxWindow(created.tmux);
        else info(`Run webmux open ${created.branches[0]}`);
      }
      return 0;
    }

    if (context.command === "list") {
      const parsed = parseListCommandArgs(context.args);
      if (!parsed) {
        stdout(formatCommandHelp("list", json));
        return 0;
      }

      if (parsed.allProjects) {
        const projects = await listAllProjects(context.port, parsed);
        if (json) {
          printJson({ projects });
        } else {
          for (const line of formatAllProjectsTable(projects)) stdout(line);
          if (projects.length === 0) stderr("No projects registered. Use `webmux project add` to add one.");
          for (const { name, prefix, error } of projects) {
            if (error !== undefined) stderr(`error: failed to list worktrees of ${name} (${prefix}): ${error}`);
          }
        }
        return projects.some((project) => project.error !== undefined) ? 1 : 0;
      }

      const { worktrees } = await withProjectApi((api) => api.fetchWorktrees());
      const shown = selectWorktrees(worktrees, parsed);
      if (json) {
        printJson({ worktrees: shown });
        return 0;
      }
      for (const line of formatWorktreeTable(shown)) stdout(line);
      for (const line of listNotices(worktrees.length, shown.length, parsed)) stderr(line);
      return 0;
    }

    if (context.command === "prune") {
      const options = parseNoArgCommand("prune", context.args);
      if (!options) {
        stdout(formatCommandHelp("prune", json));
        return 0;
      }
      const dryRun = options.flag("dry-run");
      const yes = options.flag("yes");
      if (!dryRun && !yes && (json || !isInteractive())) {
        throw new CommandUsageError("prune asks for confirmation, which needs a terminal; pass --yes to skip it");
      }

      const { preview, result } = await withProjectApi(
        async (api): Promise<{ preview: PruneWorktreesResponse; result: PruneWorktreesResponse | null }> => {
          const preview = await api.pruneWorktrees({ body: { dryRun: true } });
          if (!json) for (const { branch, reason } of preview.skipped) stdout(`Skipped ${branch}: ${reason}`);
          if (preview.branches.length === 0) {
            if (!json) stdout("No closed worktrees to prune.");
            return { preview, result: null };
          }
          if (dryRun) return { preview, result: null };
          if (!yes && !(await confirmPrune(preview.branches.length))) {
            info("Aborted.");
            return { preview, result: null };
          }
          return { preview, result: await api.pruneWorktrees({ body: { branches: preview.branches } }) };
        },
      );
      if (dryRun) {
        if (json) {
          printJson({ removed: preview.branches, skipped: preview.skipped, failed: preview.failed });
        } else {
          for (const branch of preview.branches) stdout(`Would remove ${branch}`);
          for (const { branch, error } of preview.failed) stderr(`Failed to check ${branch}: ${error}`);
        }
        return preview.failed.length > 0 ? 1 : 0;
      }
      if (json) {
        printJson({
          removed: result?.branches ?? [],
          skipped: [...preview.skipped, ...(result?.skipped ?? [])],
          failed: result?.failed ?? [],
        });
        return result && result.failed.length > 0 ? 1 : 0;
      }
      if (!result) return 0;

      for (const { branch, reason } of result.skipped) stdout(`Skipped ${branch}: ${reason}`);
      for (const { branch, error } of result.failed) stderr(`Failed to prune ${branch}: ${error}`);
      if (result.branches.length > 0) {
        stdout(
          `Pruned ${result.branches.length} worktree${result.branches.length === 1 ? "" : "s"}: ${result.branches.join(", ")}`,
        );
      } else if (result.skipped.length === 0 && result.failed.length === 0) {
        stdout("No closed worktrees to prune.");
      }
      return result.failed.length > 0 ? 1 : 0;
    }

    if (context.command === "send") {
      const parsed = parseSendCommandArgs(context.args);
      if (!parsed) {
        stdout(formatCommandHelp("send", json));
        return 0;
      }

      const { prompt, preamble } = await resolveStdinValues(
        { prompt: parsed.text, preamble: parsed.preamble },
        readStdin,
      );
      const text = requireText("prompt", prompt);
      const { id, delivery } = await withWorktree(parsed.branch, async (api, { id }) => {
        const sent = await api.sendWorktreePrompt({
          params: { id },
          body: {
            text,
            ...(preamble ? { preamble } : {}),
            ...(parsed.mode ? { mode: parsed.mode } : {}),
          },
        });
        return { id, delivery: sent.delivery };
      });

      stdout(json ? formatJson({ sent: true, worktree: id, delivery }) : formatSendDelivery(parsed.branch, delivery));
      return 0;
    }

    if (context.command === "port") {
      const resolveDefaultWorktreeTarget = deps.resolveDefaultWorktreeTarget ?? defaultResolveWorktreeTarget;
      const parsed = parsePortCommandArgs(context.args, resolveDefaultWorktreeTarget(context.projectDir));
      if (!parsed) {
        stdout(formatCommandHelp("port", json));
        return 0;
      }

      const { target } = parsed;
      await withProjectApi(async (api) => {
        const id = await resolveTargetId(api, target);
        if (parsed.action === "get") {
          const body = {
            label: parsed.label,
            ...(parsed.port !== undefined ? { port: parsed.port } : {}),
            ...(parsed.keep ? { keep: true } : {}),
          };
          const registered = await api.registerWorktreePort({ params: { id }, body });
          if (!json) {
            // Bare port on stdout so `PORT=$(webmux port get web)` works.
            stdout(String(registered.port));
            return;
          }
          const { ports } = await api.fetchWorktreePorts({ params: { id } });
          printJson(ports.find((entry) => entry.label === registered.label) ?? { ...registered, running: false });
          return;
        }
        if (parsed.action === "remove") {
          await api.deleteWorktreePort({ params: { id, label: parsed.label } });
          if (json) printJson({ released: parsed.label });
          else stdout(target.kind === "id" ? `Released ${parsed.label}` : `Released ${parsed.label} in ${target.name}`);
          return;
        }
        const { ports } = await api.fetchWorktreePorts({ params: { id } });
        if (json) printJson({ ports });
        else for (const line of formatPortTable(ports)) stdout(line);
      });
      return 0;
    }

    if (context.command === "pane") {
      const resolveDefaultTarget = deps.resolveDefaultWorktreeTarget ?? defaultResolveWorktreeTarget;
      const parsed = parsePaneCommandArgs(context.args, resolveDefaultTarget(context.projectDir));
      if (!parsed) {
        stdout(formatCommandHelp("pane", json));
        return 0;
      }

      return await withProjectApi(async (api) => {
        const id = await resolveTargetId(api, parsed.target);
        if (parsed.action === "add") {
          const pane = await api.createWorktreePane({
            params: { id },
            body: { label: parsed.label, command: parsed.command },
          });
          if (json) {
            stdout(formatJson(pane));
            return pane.running ? 0 : 1;
          }
          if (!pane.running) {
            throw new Error(
              [`Pane "${pane.label}" ${formatPaneStatus(pane)} right after starting:`, ...pane.lines].join("\n"),
            );
          }
          stdout(pane.paneId);
          return 0;
        }
        if (parsed.action === "read") {
          const query = parsed.lines !== undefined ? { lines: parsed.lines } : {};
          const pane = await api.fetchWorktreePaneOutput({ params: { id, label: parsed.label }, query });
          if (json) printJson(pane);
          else for (const line of [`[${formatPaneStatus(pane)}]`, ...pane.lines]) stdout(line);
          return 0;
        }
        if (parsed.action === "remove") {
          const { processesLeft } = await api.deleteWorktreePane({ params: { id, label: parsed.label } });
          if (processesLeft) {
            throw new Error(`Closed pane "${parsed.label}", but some of its processes survived SIGKILL`);
          }
          stdout(json ? formatJson({ removed: parsed.label }) : `Removed ${parsed.label}`);
          return 0;
        }
        const { panes } = await api.fetchWorktreePanes({ params: { id } });
        if (json) printJson({ panes });
        else for (const line of formatPaneTable(panes)) stdout(line);
        return 0;
      });
    }

    if (context.command === "artifact") {
      const resolveDefaultTarget = deps.resolveDefaultWorktreeTarget ?? defaultResolveWorktreeTarget;
      const cwd = deps.cwd ?? process.cwd();
      const parsed = parseArtifactCommandArgs(context.args, resolveDefaultTarget(context.projectDir), cwd);
      if (!parsed) {
        stdout(formatCommandHelp("artifact", json));
        return 0;
      }

      const { target } = parsed;
      await withProjectApi(async (api) => {
        const id = await resolveTargetId(api, target);
        if (parsed.action === "add") {
          const { title } = await resolveStdinValues({ title: parsed.title }, readStdin);
          const body = { path: parsed.path, ...(title !== undefined ? { title } : {}) };
          const artifact = await api.registerWorktreeArtifact({ params: { id }, body });
          // The id, then the link that opens the artifact in the dashboard viewer.
          if (json) stdout(formatJson(artifact));
          else {
            stdout(artifact.id);
            stdout(artifact.url);
          }
          return;
        }
        const { artifacts } = await api.fetchWorktreeArtifacts({ params: { id } });
        if (parsed.action === "remove") {
          const found = findArtifactByIdOrPath(artifacts, parsed.arg, cwd);
          if (!found) throw new NotFoundError(`No artifact matches: ${parsed.arg}`);
          await api.deleteWorktreeArtifact({ params: { id, artifactId: found.id } });
          stdout(json ? formatJson({ removed: found.id }) : `Removed ${found.id}`);
          return;
        }
        if (json) printJson({ artifacts });
        else for (const line of formatArtifactTable(artifacts)) stdout(line);
      });
      return 0;
    }

    if (context.command === "mode") {
      const parsed = parseModeCommandArgs(context.args);
      if (!parsed) {
        stdout(formatCommandHelp("mode", json));
        return 0;
      }
      const { mode } = parsed;
      const result = await withWorktree(parsed.branch, async (api, worktree) => {
        if (mode === undefined) return { worktree: worktree.id, mode: worktree.agentMode, changed: false };
        const body = { mode, ...(parsed.interrupt ? { interrupt: true } : {}) };
        return { worktree: worktree.id, ...(await api.setWorktreeAgentMode({ params: { id: worktree.id }, body })) };
      });
      if (json) printJson(result);
      else if (mode === undefined) stdout(result.mode ?? "terminal (chat mode is not available for this worktree)");
      else
        stdout(
          result.changed
            ? `Switched ${parsed.branch} to ${result.mode} mode`
            : `${parsed.branch} already runs in ${result.mode} mode`,
        );
      return 0;
    }

    if (context.command === "label") {
      const parsed = parseLabelCommandArgs(context.args);
      if (!parsed) {
        stdout(formatCommandHelp("label", json));
        return 0;
      }

      const { text } = await resolveStdinValues({ text: parsed.label ?? undefined }, readStdin);
      const label = parsed.label === null ? null : requireText("text", text).trim();
      const result = await withWorktree(parsed.branch, (api, { id }) =>
        api.setWorktreeLabel({ params: { id }, body: { label } }),
      );
      if (json) printJson({ label: result.label });
      else
        stdout(
          result.label
            ? `Labeled worktree ${parsed.branch} as "${result.label}"`
            : `Cleared label for ${parsed.branch}`,
        );
      return 0;
    }

    const command: BranchSubcommand = context.command;
    const branchCommand = parseBranchCommand(context.args, command);
    if (!branchCommand) {
      stdout(formatCommandHelp(command, json));
      return 0;
    }
    const { branch, options } = branchCommand;

    switch (command) {
      case "show": {
        const details = await withWorktree(branch, async (api, worktree): Promise<WorktreeDetails> => {
          const params = { id: worktree.id };
          const [{ ports }, { artifacts }] = await Promise.all([
            api.fetchWorktreePorts({ params }),
            api.fetchWorktreeArtifacts({ params }),
          ]);
          return { ...worktree, ports, artifacts };
        });
        if (json) printJson(details);
        else for (const line of formatWorktreeDetails(details)) stdout(line);
        return 0;
      }
      case "open": {
        const focus = parseFocus(options, true);
        const { tmux, worktree, chatLink } = await withProjectApi(async (api, prefix) => {
          const found = await findWorktree(api, branch);
          const { tmux } = await api.openWorktree({ params: { id: found.id }, body: {} });
          const opened = json || found.agentMode === "chat" ? await findWorktreeById(api, found.id) : null;
          // Chat mode has no agent pane: with no other pane, there is no window to show.
          const windowless = opened?.agentMode === "chat" && !opened.mux;
          return {
            tmux,
            worktree: json ? opened : null,
            chatLink: windowless ? formatWorktreeLink(serverOrigin(context.port), prefix, opened.branch) : null,
          };
        });
        if (worktree) printJson(worktree);
        else stdout(`Opened worktree ${branch}`);
        if (chatLink) {
          info(`${branch} runs in chat mode and has no tmux pane; chat with it at ${chatLink}`);
          info(`For the agent's terminal instead: webmux mode ${branch} terminal`);
          return 0;
        }
        if (focus) switchToTmuxWindow(tmux);
        return 0;
      }
      case "close": {
        const worktree = await withWorktree(branch, async (api, { id }) => {
          await api.closeWorktree({ params: { id } });
          return json ? await findWorktreeById(api, id) : null;
        });
        if (worktree) printJson(worktree);
        else stdout(`Closed worktree ${branch}`);
        return 0;
      }
      case "remove": {
        const keepBranch = options.flag("keep-branch");
        const { id, branchDeleted } = await withWorktree(branch, async (api, { id }) => {
          const { branchDeleted } = await api.removeWorktree({
            params: { id },
            body: { force: options.flag("force"), keepBranch },
          });
          return { id, branchDeleted };
        });
        if (json) printJson({ removed: id, branchDeleted });
        else
          stdout(
            `Removed worktree ${branch}${branchDeleted ? " and deleted its branch" : keepBranch ? " and kept its branch" : ""}`,
          );
        return 0;
      }
    }
  } catch (error) {
    return reportError(error, { command: context.command, json, stdout, stderr });
  }
}
