import * as p from "@clack/prompts";
import {
  createHubApi,
  createProjectApi,
  type CreateWorktreeRequest,
  type ProjectApi,
  type ProjectSummary,
  type ProjectWorktreeSnapshot,
  type PruneWorktreesResponse,
  type TmuxTarget,
  type WorktreeArtifact,
  type WorktreeCreationPhase,
  type WorktreePortListResponse,
} from "@webmux/api-contract";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseCommandArgs, parseEnvOverrides, parseNoArgCommand, type WorktreeCommandName } from "./commands";
import { reportError } from "./errors";
import { formatCommandHelp } from "./help";
import { formatJson, formatRow, formatTable, infoSink, type Cell } from "./output";
import { CommandUsageError, findWorktree, findWorktreeById, formatServerError, isConnectionError, NotFoundError, resolveServedProjectPrefix, run, serverOrigin, waitForWorktree, watchWorktreeCreation, withServerConnection } from "./shared";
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

type WorktreeListMode = "active" | "all" | "archived";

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
  /** With `toStderr`, the prompt is drawn on stderr so stdout holds only the JSON result. */
  confirmPrune?: (worktreeCount: number, toStderr: boolean) => Promise<boolean>;
  /** Resolve the served project's prefix for server-backed commands.
   *  Injectable so tests can exercise the HTTP shape without a live server. */
  resolveServedProject?: (port: number, projectDir: string) => Promise<string>;
  /** Worktree `port` and `artifact` target when `--worktree` is omitted. Defaults to the agent's
   *  `$WEBMUX_WORKTREE_ID`, else the current git branch of `projectDir`. */
  resolveDefaultWorktreeTarget?: (projectDir: string) => WorktreeTarget | null;
  /** Directory `artifact` paths are resolved against. Defaults to `process.cwd()`. */
  cwd?: string;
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

export interface ParsedAddCommand {
  input: CreateWorktreeRequest;
  detach: boolean;
}

export function parseAddCommandArgs(args: string[]): ParsedAddCommand | null {
  const parsed = parseCommandArgs("add", args);
  if (!parsed) return null;

  const input: CreateWorktreeRequest = {};
  for (const token of parsed.tokens) {
    if (token.kind === "positional") {
      if (input.branch) throw new CommandUsageError(`Unexpected argument: ${token.value}`);
      input.branch = token.value;
    } else if (token.name === "branch" && token.value !== undefined) {
      if (input.branch && input.branch !== token.value) {
        throw new CommandUsageError(`Conflicting branch values: "${input.branch}" and "${token.value}"`);
      }
      input.branch = token.value.trim();
    }
  }

  if (parsed.flag("existing")) input.mode = "existing";
  const profile = parsed.string("profile");
  if (profile !== undefined) input.profile = profile;
  const baseBranch = parsed.string("base");
  if (baseBranch !== undefined) input.baseBranch = baseBranch;
  const prompt = parsed.string("prompt");
  if (prompt !== undefined) input.prompt = prompt;

  const agents = parsed.strings("agent").map(parseAgent);
  if (agents.length > 0) input.agents = agents;

  const envOverrides = parseEnvOverrides(parsed.strings("env"));
  if (Object.keys(envOverrides).length > 0) input.envOverrides = envOverrides;

  const fromLinear = parsed.string("from-linear")?.trim();
  if (fromLinear !== undefined) {
    if (!/^[A-Z]+-\d+$/.test(fromLinear)) {
      throw new CommandUsageError(`--from-linear expects an issue id like ENG-123 (got "${fromLinear}")`);
    }
    input.fromLinear = { issueId: fromLinear };
  }

  return { input, detach: parsed.flag("detach") };
}

/** `--worktree <worktree>` wins over the default target; shared by `port` and `artifact`. */
function pickWorktreeTarget(branch: string | undefined, defaultTarget: WorktreeTarget | null): WorktreeTarget {
  const target: WorktreeTarget | null = branch !== undefined ? { kind: "branch", name: branch } : defaultTarget;
  if (!target) {
    throw new CommandUsageError("Could not tell which worktree this is; pass --worktree <worktree>");
  }
  if (target.kind === "branch" && !isValidWorktreeName(target.name)) throw new CommandUsageError("Invalid worktree name");
  return target;
}

export type ParsedPortCommand =
  | { action: "register"; target: WorktreeTarget; label: string; port?: number; keep?: true }
  | { action: "list"; target: WorktreeTarget }
  | { action: "remove"; target: WorktreeTarget; label: string };

export function parsePortCommandArgs(args: string[], defaultTarget: WorktreeTarget | null): ParsedPortCommand | null {
  const parsed = parseCommandArgs("port", args);
  if (!parsed) return null;

  const rawPort = parsed.string("port");
  let port: number | undefined;
  if (rawPort !== undefined) {
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new CommandUsageError(`Invalid port: ${rawPort}`);
    }
  }
  const keep = parsed.flag("keep");
  const target = pickWorktreeTarget(parsed.string("worktree"), defaultTarget);

  const [first, second, ...rest] = parsed.positionals;
  if (!first) throw new CommandUsageError("Missing required argument: <label>");

  if (first === "ls") {
    if (second || port !== undefined || keep) throw new CommandUsageError("The \"ls\" action takes no arguments");
    return { action: "list", target };
  }

  const isRemove = first === "rm";
  const label = isRemove ? second : first;
  const extra = isRemove ? rest[0] : second;
  if (!label) throw new CommandUsageError("Missing required argument: <label>");
  if (extra) throw new CommandUsageError(`Unexpected argument: ${extra}`);
  if (!isValidPortLabel(label)) {
    throw new CommandUsageError(`Invalid label: ${label} (use lowercase letters, digits, - or _)`);
  }
  if (isRemove) {
    if (port !== undefined || keep) throw new CommandUsageError("The \"rm\" action does not take --port or --keep");
    return { action: "remove", target, label };
  }
  return {
    action: "register",
    target,
    label,
    ...(port !== undefined ? { port } : {}),
    ...(keep ? { keep: true as const } : {}),
  };
}

export type ParsedArtifactCommand =
  | { action: "register"; target: WorktreeTarget; path: string; title?: string }
  | { action: "list"; target: WorktreeTarget }
  | { action: "remove"; target: WorktreeTarget; arg: string };

/** `<path>` is resolved against `cwd` (the caller's shell directory) so the server gets an absolute path. */
export function parseArtifactCommandArgs(args: string[], defaultTarget: WorktreeTarget | null, cwd: string): ParsedArtifactCommand | null {
  const parsed = parseCommandArgs("artifact", args);
  if (!parsed) return null;

  const title = parsed.string("title");
  const target = pickWorktreeTarget(parsed.string("worktree"), defaultTarget);

  const [first, second, ...rest] = parsed.positionals;
  if (!first) throw new CommandUsageError("Missing required argument: <path>");

  if (first === "ls") {
    if (second || title !== undefined) throw new CommandUsageError("The \"ls\" action takes no arguments");
    return { action: "list", target };
  }

  if (first === "rm") {
    if (!second) throw new CommandUsageError("Missing required argument: <id|path>");
    if (rest[0]) throw new CommandUsageError(`Unexpected argument: ${rest[0]}`);
    if (title !== undefined) throw new CommandUsageError("The \"rm\" action does not take --title");
    return { action: "remove", target, arg: second };
  }

  if (second) throw new CommandUsageError(`Unexpected argument: ${second}`);
  return {
    action: "register",
    target,
    path: resolve(cwd, first),
    ...(title !== undefined ? { title } : {}),
  };
}

/** Finds the artifact `rm <arg>` refers to: by id or by path (realpath, as the server stores it). Both matching different artifacts is ambiguous. */
export function findArtifactByIdOrPath<T extends { id: string; path: string }>(artifacts: T[], arg: string, cwd: string): T | undefined {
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
    throw new CommandUsageError(`Ambiguous: "${arg}" is artifact ${byId.id} and the path of artifact ${byPath.id}; pass the id or ./${arg}`);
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

export function parseBranchCommandArgs(args: string[], command: BranchSubcommand): string | null {
  const parsed = parseCommandArgs(command, args);
  if (!parsed) return null;
  const [branch, extra] = parsed.positionals;
  if (extra) throw new CommandUsageError(`Unexpected argument: ${extra}`);
  return requireBranch(branch);
}

export interface ParsedSendCommand {
  branch: string;
  text: string;
  preamble?: string;
}

export interface ParsedLabelCommand {
  branch: string;
  label: string | null;
}

export interface ParsedListCommand {
  mode: WorktreeListMode;
  search: string;
  allProjects: boolean;
}

export function parseLabelCommandArgs(args: string[]): ParsedLabelCommand | null {
  const parsed = parseCommandArgs("label", args);
  if (!parsed) return null;

  let branch: string | undefined;
  let optionLabel: string | null = null;
  const labelParts: string[] = [];
  for (const token of parsed.tokens) {
    if (token.kind === "option") {
      if (token.name !== "label") continue;
      if (optionLabel !== null) {
        throw new CommandUsageError("Cannot use --label more than once");
      }
      optionLabel = token.value ?? "";
    } else if (!branch) {
      branch = token.value;
    } else if (optionLabel !== null) {
      throw new CommandUsageError("Cannot use --label with a positional label");
    } else {
      labelParts.push(token.value);
    }
  }

  const validBranch = requireBranch(branch);
  if (optionLabel !== null && labelParts.length > 0) {
    throw new CommandUsageError("Cannot use --label with a positional label");
  }

  const clear = parsed.flag("clear");
  const label = (optionLabel ?? labelParts.join(" ")).trim();
  if (clear && label) {
    throw new CommandUsageError("Cannot use --clear with a label");
  }

  if (!clear && !label) {
    throw new CommandUsageError("Missing required argument: <label>");
  }

  return {
    branch: validBranch,
    label: clear ? null : label,
  };
}

export function parseSendCommandArgs(args: string[]): ParsedSendCommand | null {
  const parsed = parseCommandArgs("send", args);
  if (!parsed) return null;

  let branch: string | undefined;
  let text: string | undefined;
  for (const token of parsed.tokens) {
    if (token.kind === "option") {
      if (token.name !== "prompt") continue;
      if (text) throw new CommandUsageError("Cannot use --prompt with a positional prompt argument");
      text = token.value;
    } else if (!branch) {
      branch = token.value;
    } else if (!text) {
      text = token.value;
    } else {
      throw new CommandUsageError(`Unexpected argument: ${token.value}. Use either a positional prompt or --prompt, not both`);
    }
  }

  const validBranch = requireBranch(branch);
  if (!text) {
    throw new CommandUsageError("Missing required argument: <prompt>");
  }

  return { branch: validBranch, text, preamble: parsed.string("preamble") };
}

export function parseListCommandArgs(args: string[]): ParsedListCommand | null {
  const parsed = parseCommandArgs("list", args);
  if (!parsed) return null;

  let mode: WorktreeListMode = "active";
  for (const token of parsed.tokens) {
    if (token.kind === "positional") throw new CommandUsageError(`Unknown option: ${token.value}`);
    if (token.name === "all") {
      if (mode === "archived") {
        throw new CommandUsageError("Cannot use --all with --archived");
      }
      mode = "all";
    } else if (token.name === "archived") {
      if (mode === "all") {
        throw new CommandUsageError("Cannot use --archived with --all");
      }
      mode = "archived";
    }
  }

  return { mode, search: parsed.string("search") ?? "", allProjects: parsed.flag("all-projects") };
}

async function defaultConfirmPrune(worktreeCount: number, toStderr: boolean): Promise<boolean> {
  const response = await p.confirm({
    message: `Prune ${worktreeCount} closed worktree${worktreeCount === 1 ? "" : "s"}? This action cannot be undone.`,
    initialValue: false,
    ...(toStderr ? { output: process.stderr } : {}),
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

/** The worktrees `list` shows once its search and archive filters apply, and how many archived ones it hid. */
export interface WorktreeSelection {
  worktrees: ProjectWorktreeSnapshot[];
  hiddenArchivedCount: number;
}

function matchesListSearch(worktree: ProjectWorktreeSnapshot, query: string): boolean {
  const searchText = [worktree.label ?? "", worktree.branch, worktree.baseBranch ?? "", worktree.profile ?? "", worktree.agentName ?? ""].join(" ");
  return query.length === 0 || searchText.toLowerCase().includes(query.toLowerCase());
}

export function selectWorktrees(worktrees: ProjectWorktreeSnapshot[], options: ParsedListCommand): WorktreeSelection {
  const query = options.search.trim();
  const matching = worktrees.filter((worktree) => matchesListSearch(worktree, query));
  return {
    worktrees: matching.filter((worktree) => {
      if (options.mode === "all") return true;
      if (options.mode === "archived") return worktree.archived;
      return !worktree.archived;
    }),
    hiddenArchivedCount: options.mode === "active" ? matching.filter((worktree) => worktree.archived).length : 0,
  };
}

/** What `list` says about the rows it did not print, on stderr so stdout keeps only the table. */
export function listNotices(totalCount: number, selection: WorktreeSelection, options: ParsedListCommand): string[] {
  if (totalCount === 0) return ["No worktrees found."];
  const { hiddenArchivedCount } = selection;
  const hiddenSuffix = `${hiddenArchivedCount} archived worktree${hiddenArchivedCount === 1 ? "" : "s"}`;
  if (selection.worktrees.length > 0) {
    return hiddenArchivedCount > 0 ? [`Hidden ${hiddenSuffix}. Use --all or --archived.`] : [];
  }
  if (hiddenArchivedCount > 0) return [`No active worktrees found. ${hiddenSuffix} hidden. Use --all or --archived.`];
  if (options.mode === "archived") return ["No archived worktrees found."];
  const query = options.search.trim();
  return [query ? `No worktrees found for "${query}".` : "No worktrees found."];
}

export const WORKTREE_COLUMNS = ["branch", "id", "label", "status", "mux", "archived", "profile", "agentName"] as const;

function worktreeCells(worktree: ProjectWorktreeSnapshot): Cell[] {
  return [worktree.branch, worktree.id, worktree.label, worktree.status, worktree.mux, worktree.archived, worktree.profile, worktree.agentName];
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
  const outcome = details.oneshotOutcome;
  const rows: Cell[][] = [
    ["id", details.id],
    ["branch", details.branch],
    ["label", details.label],
    ["status", details.status],
    ["mux", details.mux],
    ["path", details.path],
    ["baseBranch", details.baseBranch],
    ["profile", details.profile],
    ["agentName", details.agentName],
    ["dirty", details.dirty],
    ["unpushed", details.unpushed],
    ["archived", details.archived],
    ["oneshotOutcome", outcome?.kind, ...outcome?.kind === "agentFinished" ? [outcome.agentStatus, outcome.prOpened] : []],
    ...details.prs.map((pr) => ["prs", pr.number, pr.state, pr.url]),
    ...details.services.map((service) => ["services", service.name, service.port, service.running]),
    ...details.ports.map((entry) => ["ports", entry.label, entry.port, entry.keep, entry.running]),
    ...details.artifacts.map((artifact) => ["artifacts", artifact.id, artifact.kind, artifact.title, artifact.path, artifact.exists]),
  ];
  return rows.map(formatRow);
}

export const PORT_COLUMNS = ["label", "port", "keep", "running"] as const;

export function formatPortTable(ports: WorktreePortListResponse["ports"]): string[] {
  return formatTable(PORT_COLUMNS, ports.map((entry) => [entry.label, entry.port, entry.keep, entry.running]));
}

export const ARTIFACT_COLUMNS = ["id", "kind", "title", "path", "exists"] as const;

export function formatArtifactTable(artifacts: WorktreeArtifact[]): string[] {
  return formatTable(ARTIFACT_COLUMNS, artifacts.map((artifact) => [artifact.id, artifact.kind, artifact.title, artifact.path, artifact.exists]));
}

/** Every served project with its filtered worktrees. A project whose listing failed carries the error. */
async function listAllProjects(port: number, options: ParsedListCommand): Promise<ProjectWorktreeListing[]> {
  const origin = serverOrigin(port);
  const { projects } = await withServerConnection(port, () => createHubApi({ origin }).fetchProjects());
  const listings = await Promise.allSettled(projects.map((project) => createProjectApi(project.prefix, { origin }).fetchWorktrees()));
  return projects.map((project: ProjectSummary, index): ProjectWorktreeListing => {
    const base = { prefix: project.prefix, name: project.name, path: project.path };
    const listing = listings[index];
    if (listing.status === "rejected") return { ...base, worktrees: [], error: formatServerError(listing.reason, port) };
    return { ...base, worktrees: selectWorktrees(listing.value.worktrees, options).worktrees };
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
  const withProjectApi = async <T>(fn: (api: ProjectApi) => Promise<T>): Promise<T> => {
    const api = createProjectApi(
      await withServerConnection(context.port, () => resolveServedProject(context.port, context.projectDir)),
      { origin: serverOrigin(context.port) },
    );
    return await withServerConnection(context.port, () => fn(api));
  };
  const withWorktree = <T>(branch: string, fn: (api: ProjectApi, worktree: ProjectWorktreeSnapshot) => Promise<T>): Promise<T> =>
    withProjectApi(async (api) => fn(api, await findWorktree(api, branch)));
  const resolveTargetId = async (api: ProjectApi, target: WorktreeTarget): Promise<string> =>
    target.kind === "id" ? target.id : (await findWorktree(api, target.name)).id;
  const switchToTmuxWindow = deps.switchToTmuxWindow ?? defaultSwitchToTmuxWindow;
  const confirmPrune = deps.confirmPrune ?? defaultConfirmPrune;

  try {
    if (context.command === "add") {
      const parsed = parseAddCommandArgs(context.args);
      if (!parsed) {
        stdout(formatCommandHelp("add", json));
        return 0;
      }

      if (parsed.input.fromLinear) info(`Resolving Linear issue ${parsed.input.fromLinear.issueId}...`);
      const created = await withProjectApi(async (api): Promise<{ ids: string[]; branches: string[]; tmux: TmuxTarget | null }> => {
        const worktreeId = crypto.randomUUID();
        try {
          const result = await watchWorktreeCreation(
            api,
            worktreeId,
            api.createWorktree({ body: { ...parsed.input, worktreeId } }),
            (phase) => info(PHASE_LABELS[phase]),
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
          info("Lost the connection to the server; waiting for the worktree to finish creating...");
          const worktree = await waitForWorktree(
            api,
            worktreeId,
            ({ worktree }) => worktree && worktree.creation === null && worktree.mux ? worktree : null,
            { intervalMs: deps.creationPollIntervalMs ?? 1000, timeoutMs: CREATION_FOLLOW_TIMEOUT_MS },
          );
          if (!worktree) throw error;
          return { ids: [worktree.id], branches: [worktree.branch], tmux: null };
        }
      });
      if (json) {
        const { worktrees } = await withProjectApi((api) => api.fetchWorktrees());
        printJson({ worktrees: created.ids.flatMap((id) => worktrees.filter((worktree) => worktree.id === id)) });
      } else {
        for (const branch of created.branches) stdout(`Created worktree ${branch}`);
      }
      if (!parsed.detach) {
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
      const selection = selectWorktrees(worktrees, parsed);
      if (json) {
        printJson({ worktrees: selection.worktrees });
        return 0;
      }
      for (const line of formatWorktreeTable(selection.worktrees)) stdout(line);
      for (const line of listNotices(worktrees.length, selection, parsed)) stderr(line);
      return 0;
    }

    if (context.command === "prune") {
      if (!parseNoArgCommand("prune", context.args)) {
        stdout(formatCommandHelp("prune", json));
        return 0;
      }

      const { dryRunSkipped, result } = await withProjectApi(async (api): Promise<{ dryRunSkipped: PruneWorktreesResponse["skipped"]; result: PruneWorktreesResponse | null }> => {
        const { branches, skipped } = await api.pruneWorktrees({ body: { dryRun: true } });
        if (!json) for (const { branch, reason } of skipped) stdout(`Skipped ${branch}: ${reason}`);
        if (branches.length === 0) {
          if (!json) stdout("No closed worktrees to prune.");
          return { dryRunSkipped: skipped, result: null };
        }
        if (!await confirmPrune(branches.length, json)) {
          info("Aborted.");
          return { dryRunSkipped: skipped, result: null };
        }
        return { dryRunSkipped: skipped, result: await api.pruneWorktrees({ body: { branches } }) };
      });
      if (json) {
        printJson({ removed: result?.branches ?? [], skipped: [...dryRunSkipped, ...(result?.skipped ?? [])], failed: result?.failed ?? [] });
        return result && result.failed.length > 0 ? 1 : 0;
      }
      if (!result) return 0;

      for (const { branch, reason } of result.skipped) stdout(`Skipped ${branch}: ${reason}`);
      for (const { branch, error } of result.failed) stderr(`Failed to prune ${branch}: ${error}`);
      if (result.branches.length > 0) {
        stdout(`Pruned ${result.branches.length} worktree${result.branches.length === 1 ? "" : "s"}: ${result.branches.join(", ")}`);
      } else if (result.skipped.length === 0 && result.failed.length === 0) {
        stdout("No closed worktrees to prune.");
      }
      return result.failed.length > 0 ? 1 : 0;
    }

    if (context.command === "restore") {
      if (!parseNoArgCommand("restore", context.args)) {
        stdout(formatCommandHelp("restore", json));
        return 0;
      }

      const outcome = await withProjectApi((api) => api.restoreSessions());
      const { restored, skipped, failed } = outcome;
      if (json) {
        printJson(outcome);
      } else if (restored.length + skipped.length + failed.length === 0) {
        stdout("No saved sessions to restore.");
        return 0;
      } else {
        for (const { branch } of restored) stdout(`Restored ${branch}`);
        for (const { branch, reason } of skipped) {
          if (reason === "already open") stdout(`Already open: ${branch}`);
          else stderr(`Skipping ${branch}: ${reason}`);
        }
        for (const { branch, error } of failed) stderr(`Failed to restore ${branch}: ${error}`);

        const summaryParts = [`Restored ${restored.length} session${restored.length === 1 ? "" : "s"}`];
        if (skipped.length > 0) summaryParts.push(`skipped ${skipped.length}`);
        if (failed.length > 0) summaryParts.push(`${failed.length} failed`);
        stdout(`${summaryParts.join(", ")}.`);
      }

      if (restored.length > 0) switchToTmuxWindow(restored[0].tmux);
      return failed.length > 0 ? 1 : 0;
    }

    if (context.command === "send") {
      const parsed = parseSendCommandArgs(context.args);
      if (!parsed) {
        stdout(formatCommandHelp("send", json));
        return 0;
      }

      const id = await withWorktree(parsed.branch, async (api, { id }) => {
        await api.sendWorktreePrompt({
          params: { id },
          body: {
            text: parsed.text,
            ...(parsed.preamble ? { preamble: parsed.preamble } : {}),
          },
        });
        return id;
      });

      stdout(json ? formatJson({ sent: true, worktree: id }) : `Sent prompt to ${parsed.branch}`);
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
        if (parsed.action === "register") {
          const body = {
            label: parsed.label,
            ...(parsed.port !== undefined ? { port: parsed.port } : {}),
            ...(parsed.keep ? { keep: true } : {}),
          };
          const registered = await api.registerWorktreePort({ params: { id }, body });
          if (!json) {
            // Bare port on stdout so `PORT=$(webmux port web)` works.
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
        if (parsed.action === "register") {
          const body = { path: parsed.path, ...(parsed.title !== undefined ? { title: parsed.title } : {}) };
          const artifact = await api.registerWorktreeArtifact({ params: { id }, body });
          // Bare id on stdout so `ID=$(webmux artifact plan.md)` works.
          stdout(json ? formatJson(artifact) : artifact.id);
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

    if (context.command === "label") {
      const parsed = parseLabelCommandArgs(context.args);
      if (!parsed) {
        stdout(formatCommandHelp("label", json));
        return 0;
      }

      const result = await withWorktree(parsed.branch, (api, { id }) =>
        api.setWorktreeLabel({ params: { id }, body: { label: parsed.label } }),
      );
      if (json) printJson({ label: result.label });
      else stdout(result.label ? `Labeled worktree ${parsed.branch} as "${result.label}"` : `Cleared label for ${parsed.branch}`);
      return 0;
    }

    const command: BranchSubcommand = context.command;
    const branch = parseBranchCommandArgs(context.args, command);
    if (!branch) {
      stdout(formatCommandHelp(command, json));
      return 0;
    }

    switch (command) {
      case "show": {
        const details = await withWorktree(branch, async (api, worktree): Promise<WorktreeDetails> => {
          const params = { id: worktree.id };
          const [{ ports }, { artifacts }] = await Promise.all([api.fetchWorktreePorts({ params }), api.fetchWorktreeArtifacts({ params })]);
          return { ...worktree, ports, artifacts };
        });
        if (json) printJson(details);
        else for (const line of formatWorktreeDetails(details)) stdout(line);
        return 0;
      }
      case "open": {
        const { tmux, worktree } = await withWorktree(branch, async (api, { id }) => {
          const { tmux } = await api.openWorktree({ params: { id }, body: {} });
          return { tmux, worktree: json ? await findWorktreeById(api, id) : null };
        });
        if (worktree) printJson(worktree);
        else stdout(`Opened worktree ${branch}`);
        switchToTmuxWindow(tmux);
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
        const id = await withWorktree(branch, async (api, { id }) => {
          await api.removeWorktree({ params: { id } });
          return id;
        });
        stdout(json ? formatJson({ removed: id }) : `Removed worktree ${branch}`);
        return 0;
      }
    }
  } catch (error) {
    return reportError(error, { command: context.command, json, stdout, stderr });
  }
}
