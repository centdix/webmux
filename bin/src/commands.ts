import { parseArgs } from "node:util";

// One table of every `webmux` command: it drives argument parsing, help text and
// the shell completion scripts, so none of them can drift from the others.

/**
 * Thrown by argparse functions to signal usage errors (e.g. missing flag value,
 * unknown option). Caught at the command entry point so the CLI can print the
 * help banner alongside the message.
 */
export class CommandUsageError extends Error {}

export interface FlagSpec {
  /** Long name without the leading `--`. */
  name: string;
  short?: string;
  /** Value placeholder shown in help; its presence makes the flag take a value. */
  value?: string;
  help: string | readonly string[];
  /** Shorter description for shell completion (defaults to `help`). */
  completion?: string;
  /** Accepted but not shown in help. */
  hidden?: boolean;
}

export interface CompletionChoice {
  name: string;
  help: string;
}

/** What the shell completes after the command name. Always local: branches come from `git worktree list`. */
export type CommandCompletion =
  | { kind: "branch" }
  | { kind: "flags" }
  | { kind: "choices"; label: string; choices: readonly CompletionChoice[]; files?: boolean };

export interface CommandSpec {
  name: string;
  summary: string;
  /** Synopsis lines shown after `Usage:`, without the leading indent. */
  usage?: readonly string[];
  description?: readonly string[];
  flags?: readonly FlagSpec[];
  completion?: CommandCompletion;
}

const branchUsage = (name: string): Pick<CommandSpec, "usage" | "completion"> => ({
  usage: [`webmux ${name} <branch>`],
  completion: { kind: "branch" },
});

const worktreeFlag: FlagSpec = { name: "worktree", value: "<branch>", help: "Target worktree (defaults to the current one)" };

export const COMMANDS = [
  { name: "serve", summary: "Start the dashboard server (--app opens in app mode)" },
  { name: "init", summary: "Interactive project setup" },
  {
    name: "service",
    summary: "Manage webmux as a system service",
    completion: {
      kind: "choices",
      label: "action",
      choices: [
        { name: "install", help: "Install webmux as a system service" },
        { name: "uninstall", help: "Remove the system service" },
        { name: "restart", help: "Restart the service" },
        { name: "status", help: "Show service status" },
        { name: "logs", help: "Show service logs" },
      ],
    },
  },
  { name: "update", summary: "Update webmux to the latest version" },
  {
    name: "add",
    summary: "Create a worktree using the dashboard lifecycle",
    usage: ["webmux add [branch] [--existing] [--base <branch>] [--profile <name>] [--agent <id>] [--prompt <text>] [--env KEY=VALUE] [--detach] [--from-linear <issue-id>]"],
    flags: [
      { name: "existing", help: "Use an existing local or remote branch instead of creating a new one" },
      { name: "base", value: "<branch>", help: "Base branch for a new worktree (defaults to config)" },
      { name: "profile", value: "<name>", help: "Worktree profile from .webmux.yaml" },
      { name: "agent", value: "<id>", help: "Agent id to launch (repeatable)" },
      { name: "prompt", value: "<text>", help: "Initial agent prompt" },
      { name: "env", value: "KEY=VALUE", help: "Runtime env override (repeatable)" },
      { name: "detach", short: "d", help: "Create worktree without switching to it" },
      { name: "from-linear", value: "ID", help: ["Bootstrap from a Linear issue — loads the issue body as", "context, plus the branch of any linked PR"] },
      { name: "branch", value: "<branch>", help: "Branch name (alternative to positional arg)", hidden: true },
    ],
  },
  {
    name: "oneshot",
    summary: "Run a worktree start-to-finish, streaming logs to stdout",
    usage: [
      "webmux oneshot [branch] --prompt <text> [--agent <id>] [--base <branch>] [--profile <name>]",
      "                        [--env KEY=VALUE]... [--keep-open]",
      "webmux oneshot --resume <branch> --prompt <text>",
    ],
    description: [
      "Runs an agent worktree start-to-finish, streaming the conversation to stdout.",
      "Does not change the focused tmux session. The server-side oneshot watcher",
      "closes the worktree session once the agent finishes — even if this CLI is",
      "killed mid-run.",
      "Opening the worktree in the browser and interacting with it disarms the watcher.",
      "",
      "Exit codes: 0 if the agent opened a PR / the user took over via the browser;",
      "1 if the agent went idle without opening a PR; 130 on Ctrl-C (worktree keeps",
      "running, resume with `webmux oneshot --resume <branch>`).",
    ],
    flags: [
      { name: "resume", value: "<branch>", help: "Resume an existing local worktree instead of creating one" },
      { name: "prompt", value: "<text>", help: "Initial agent prompt (required; follow-up nudge when --resume)" },
      { name: "agent", value: "<id>", help: "Agent id to launch" },
      { name: "base", value: "<branch>", help: "Base branch for a new worktree (defaults to config)" },
      { name: "profile", value: "<name>", help: "Worktree profile from .webmux.yaml" },
      { name: "env", value: "KEY=VALUE", help: "Runtime env override (repeatable)" },
      { name: "keep-open", help: "Don't auto-close the worktree session when the agent finishes" },
    ],
  },
  {
    name: "list",
    summary: "List worktrees and their status",
    usage: ["webmux list [--all|--archived] [--search <text>] [--all-projects]"],
    flags: [
      { name: "all", help: "Include archived worktrees" },
      { name: "archived", help: "Show only archived worktrees" },
      { name: "search", value: "<text>", help: "Filter worktrees by branch/profile/agent" },
      {
        name: "all-projects",
        help: "List worktrees of every project the server serves, grouped by project (missing or broken registry entries are skipped by the server)",
        completion: "List worktrees of every registered project",
      },
    ],
    completion: { kind: "flags" },
  },
  { name: "open", summary: "Open an existing worktree session", ...branchUsage("open") },
  { name: "close", summary: "Close a worktree session without removing it", ...branchUsage("close") },
  { name: "refresh", summary: "Refresh an agent terminal from saved chat", ...branchUsage("refresh") },
  { name: "archive", summary: "Hide a worktree from the default list", ...branchUsage("archive") },
  { name: "unarchive", summary: "Show an archived worktree again", ...branchUsage("unarchive") },
  {
    name: "label",
    summary: "Set or clear a workspace label",
    usage: ["webmux label <branch> <label>", "webmux label <branch> --clear"],
    flags: [
      { name: "clear", help: "Clear the workspace label" },
      { name: "label", value: "<text>", help: "Label text" },
    ],
    completion: { kind: "branch" },
  },
  {
    name: "profile",
    summary: "Switch a worktree to another profile",
    usage: ["webmux profile <branch> <profile>"],
    description: [
      "Switches the worktree to another profile from .webmux.yaml. An open",
      "worktree is restarted with the new pane layout and commands; a closed",
      "one picks the new profile up on its next open.",
    ],
    flags: [{ name: "profile", value: "<name>", help: "Profile name (alternative to positional arg)" }],
    completion: { kind: "branch" },
  },
  { name: "remove", summary: "Remove a worktree", ...branchUsage("remove") },
  { name: "merge", summary: "Merge a worktree into the main branch and remove it", ...branchUsage("merge") },
  {
    name: "send",
    summary: "Send a prompt to a running worktree agent",
    usage: ["webmux send <branch> <prompt> [--preamble <text>]"],
    flags: [
      { name: "prompt", value: "<text>", help: "Prompt text (alternative to positional arg)" },
      { name: "preamble", value: "<text>", help: "Preamble text sent before the prompt" },
    ],
    completion: { kind: "branch" },
  },
  {
    name: "tab",
    summary: "List, create, switch, or close agent tabs in a worktree",
    usage: [
      "webmux tab <branch>                 List the agent tabs (★ marks the active one)",
      "webmux tab <branch> new             Create a new forked tab",
      "webmux tab <branch> switch <tabId>  Switch the visible agent pane to a tab",
      "webmux tab <branch> close <tabId>   Delete a forked tab",
    ],
    completion: { kind: "branch" },
  },
  {
    name: "port",
    summary: "Get, list, or release a dev-server port for a worktree",
    usage: [
      "webmux port <label> [--port <n>] [--keep]   Get a port for a service and print it",
      "webmux port ls                              List registered ports",
      "webmux port rm <label>                      Release a port",
    ],
    description: [
      "The same label returns the same port. A port is shown in the dashboard",
      "while something listens on it, and released after 5 minutes idle (unless",
      "kept) or when the worktree is removed.",
    ],
    flags: [
      { name: "port", value: "<n>", help: "Register a port the service already uses" },
      { name: "keep", help: "Never release the port for being idle" },
      worktreeFlag,
    ],
    completion: {
      kind: "choices",
      label: "port subcommand",
      choices: [{ name: "ls", help: "List registered ports" }, { name: "rm", help: "Release a port" }],
    },
  },
  {
    name: "artifact",
    summary: "Register, list, or unregister a file shown in the dashboard",
    usage: [
      "webmux artifact <path> [--title <text>]   Register a file to show in the dashboard and print its id",
      "webmux artifact ls                        List registered artifacts",
      "webmux artifact rm <id|path>              Unregister an artifact (never deletes the file)",
    ],
    description: [
      "\"ls\" and \"rm\" are reserved: register a file named \"ls\" as ./ls.",
      "Registering the same path again updates the existing artifact.",
    ],
    flags: [
      { name: "title", value: "<text>", help: "Title shown in the dashboard (register only)" },
      worktreeFlag,
    ],
    completion: {
      kind: "choices",
      label: "artifact subcommand",
      choices: [{ name: "ls", help: "List artifacts" }, { name: "rm", help: "Unregister an artifact" }],
      files: true,
    },
  },
  { name: "prune", summary: "Remove all closed (not open) worktrees in the current project", usage: ["webmux prune"] },
  {
    name: "restore",
    summary: "Re-open all worktree sessions that were open before",
    usage: ["webmux restore"],
    description: ["Re-open every worktree session that was open the last time sessions were saved."],
  },
  {
    name: "project",
    summary: "List, add, or remove projects served by the dashboard",
    completion: {
      kind: "choices",
      label: "project subcommand",
      choices: [
        { name: "ls", help: "List projects" },
        { name: "add", help: "Add a project" },
        { name: "rm", help: "Remove a project by prefix" },
      ],
    },
  },
  {
    name: "completion",
    summary: "Generate shell completion script (bash, zsh)",
    completion: {
      kind: "choices",
      label: "shell",
      choices: [{ name: "bash", help: "Bash completion script" }, { name: "zsh", help: "Zsh completion script" }],
    },
  },
] as const satisfies readonly CommandSpec[];

export type CommandName = (typeof COMMANDS)[number]["name"];

/** Commands with their own entry point; every other command is handled by `worktree-commands.ts`. */
export const STANDALONE_COMMANDS = ["serve", "init", "service", "update", "oneshot", "project", "completion"] as const satisfies readonly CommandName[];

export type WorktreeCommandName = Exclude<CommandName, (typeof STANDALONE_COMMANDS)[number]>;

export function isWorktreeCommandName(name: CommandName): name is WorktreeCommandName {
  return !(STANDALONE_COMMANDS as readonly CommandName[]).includes(name);
}

const HELP_FLAG: FlagSpec = { name: "help", short: "h", help: "Show this help message" };

/** Global options, accepted before the command (and after `serve`). */
export const ROOT_FLAGS: FlagSpec[] = [
  { name: "port", value: "N", help: ["Set port (default: 5111).", "Without --port, CLI commands target the live server for this project."] },
  { name: "app", help: "Open dashboard in browser app mode (minimal window)" },
  { name: "debug", help: "Show debug-level logs" },
  { name: "version", short: "V", help: "Show version number" },
  HELP_FLAG,
];

export function isCommandName(value: string): value is CommandName {
  return COMMANDS.some((command) => command.name === value);
}

export function getCommandSpec(name: CommandName): CommandSpec {
  const spec: CommandSpec | undefined = COMMANDS.find((command) => command.name === name);
  if (!spec) throw new Error(`Unknown command: ${name}`);
  return spec;
}

/** The fixed first arguments a command accepts (e.g. `service` actions). */
export function getCommandChoices(name: CommandName): string[] {
  const completion = getCommandSpec(name).completion;
  return completion?.kind === "choices" ? completion.choices.map((choice) => choice.name) : [];
}

/** Commands whose first argument is a worktree branch (completed from `git worktree list`). */
export const BRANCH_COMMANDS: readonly string[] = COMMANDS
  .filter((command: CommandSpec) => command.completion?.kind === "branch")
  .map((command) => command.name);

// ── Help ───────────────────────────────────────────────────────────────────

function flagLabel(flag: FlagSpec): string {
  const long = `--${flag.name}${flag.value ? ` ${flag.value}` : ""}`;
  return flag.short ? `-${flag.short}, ${long}` : long;
}

/** Two-column rows: the label padded to `width`, continuation lines aligned under the text. */
export function formatRows(rows: { label: string; help: string | readonly string[] }[], width: number): string[] {
  return rows.flatMap(({ label, help }) => {
    const [first = "", ...rest] = typeof help === "string" ? [help] : help;
    const padded = label.length < width ? label.padEnd(width) : `${label} `;
    return [`  ${padded}${first}`, ...rest.map((line) => `  ${" ".repeat(width)}${line}`)];
  });
}

export function formatFlagRows(flags: FlagSpec[], width: number): string[] {
  return formatRows(flags.filter((flag) => !flag.hidden).map((flag) => ({ label: flagLabel(flag), help: flag.help })), width);
}

export function getCommandUsage(name: CommandName): string {
  const spec = getCommandSpec(name);
  const usage = spec.usage ?? [`webmux ${spec.name}`];
  const lines = ["Usage:", ...usage.map((line) => `  ${line}`)];
  if (spec.description) lines.push("", ...spec.description);
  const flags = spec.flags ?? [];
  if (flags.length > 0 || usage.length > 1) {
    lines.push("", "Options:", ...formatFlagRows([...flags, { ...HELP_FLAG, short: undefined }], 25));
  }
  return lines.join("\n");
}

// ── Parsing ────────────────────────────────────────────────────────────────

/** Parses `--env KEY=VALUE` values into an override map (later keys win). */
export function parseEnvOverrides(values: string[]): Record<string, string> {
  const envOverrides: Record<string, string> = {};
  for (const value of values) {
    const separatorIndex = value.indexOf("=");
    if (separatorIndex <= 0) {
      throw new CommandUsageError("--env must use KEY=VALUE");
    }
    envOverrides[value.slice(0, separatorIndex)] = value.slice(separatorIndex + 1);
  }
  return envOverrides;
}

export type ArgToken =
  | { kind: "option"; name: string; value: string | undefined }
  | { kind: "positional"; value: string };

export interface ParsedCommandArgs {
  /** Options and positionals in command-line order, for rules that depend on it. */
  tokens: ArgToken[];
  positionals: string[];
  /** True when the boolean flag was passed. */
  flag(name: string): boolean;
  /** The last value of a value flag. */
  string(name: string): string | undefined;
  /** Every value of a repeatable flag, in order. */
  strings(name: string): string[];
}

/** Raw `util.parseArgs` tokens. Lenient mode so a value may start with a dash and errors keep the CLI's wording. */
export function tokenizeArgs(args: string[], flags: FlagSpec[]) {
  const options = Object.fromEntries(flags.map((flag) => [
    flag.name,
    { type: flag.value ? "string" as const : "boolean" as const, ...(flag.short ? { short: flag.short } : {}) },
  ]));
  return parseArgs({ args, options, strict: false, allowPositionals: true, tokens: true }).tokens;
}

type RawArgToken = ReturnType<typeof tokenizeArgs>[number];

/** True when an option token spans its whole argument: not part of a grouped `-abc`, and no `=value` on a boolean flag. */
function isWholeOption(token: Extract<RawArgToken, { kind: "option" }>, args: string[], flag: FlagSpec): boolean {
  const raw = args[token.index];
  if (token.inlineValue) return Boolean(flag.value) && raw === `${token.rawName}=${token.value}`;
  return raw === token.rawName;
}

/** Validates one token: unknown options, `--`, grouped short flags and `--bool=x` are `Unknown option: <arg>`;
 *  a value flag at the end of the line is `--flag requires a value`. */
function checkToken(token: RawArgToken, args: string[], known: Map<string, FlagSpec>): ArgToken {
  const raw = args[token.index] ?? "";
  if (token.kind === "positional" && !raw.startsWith("-")) return { kind: "positional", value: token.value };
  if (token.kind !== "option") throw new CommandUsageError(`Unknown option: ${raw}`);
  const flag = known.get(token.name);
  if (!flag || !isWholeOption(token, args, flag)) throw new CommandUsageError(`Unknown option: ${raw}`);
  if (flag.value && token.value === undefined) throw new CommandUsageError(`--${flag.name} requires a value`);
  return { kind: "option", name: flag.name, value: token.value };
}

/** Parses a command's arguments against its table entry. Returns null for `--help` / `-h` unless an earlier argument is invalid. */
export function parseCommandArgs(name: CommandName, args: string[]): ParsedCommandArgs | null {
  const flags = [...getCommandSpec(name).flags ?? [], HELP_FLAG];
  const known = new Map(flags.map((flag) => [flag.name, flag]));
  const tokens: ArgToken[] = [];
  for (const rawToken of tokenizeArgs(args, flags)) {
    if (rawToken.kind === "positional" && rawToken.value === "") continue;
    const token = checkToken(rawToken, args, known);
    if (token.kind === "option" && token.name === HELP_FLAG.name) return null;
    tokens.push(token);
  }
  const values = (flagName: string): string[] => {
    if (!known.has(flagName)) throw new Error(`webmux ${name} has no --${flagName} flag`);
    return tokens.flatMap((token) => token.kind === "option" && token.name === flagName ? [token.value ?? ""] : []);
  };
  return {
    tokens,
    positionals: tokens.flatMap((token) => token.kind === "positional" ? [token.value] : []),
    flag: (flagName) => values(flagName).length > 0,
    string: (flagName) => values(flagName).at(-1),
    strings: values,
  };
}
