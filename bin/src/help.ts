import {
  COMMANDS,
  CommandUsageError,
  ROOT_FLAGS,
  ROOT_SYNOPSIS,
  formatExitCodeRows,
  formatFlagRows,
  formatRows,
  getCommandSpec,
  getCommandUsage,
  isCommandName,
  parseCommandArgs,
  type CommandSpec,
  type CompletionChoice,
  type FlagSpec,
} from "./commands";
import { EXIT_CODE_TABLE, type ExitCodeEntry, type GlobalExitCodeEntry } from "./exit-codes";

export function getRootUsage(): string {
  return [
    "",
    "webmux — Dev dashboard for managing Git worktrees",
    "",
    "Usage:",
    `  ${ROOT_SYNOPSIS}`,
    "",
    "Commands:",
    ...formatRows(COMMANDS.map((command) => ({ label: `webmux ${command.name}`, help: command.summary })), 20),
    "",
    "Options:",
    ...formatFlagRows(ROOT_FLAGS, 20),
    "",
    "Exit codes:",
    ...formatExitCodeRows(EXIT_CODE_TABLE),
    "",
    "Environment:",
    "  PORT             Same as --port (flag takes precedence). Ignored inside a",
    "                   webmux worktree shell, where it is the app's dev-server port.",
    "",
    "Run `webmux help <command>` for a command's options, `webmux help --json` for the whole CLI.",
    "",
  ].join("\n");
}

export interface HelpFlagJson {
  name: string;
  short?: string;
  /** Value placeholder; absent for a boolean flag. */
  value?: string;
  help: string;
}

export interface HelpCommandJson {
  name: string;
  summary: string;
  usage: string[];
  description: string[];
  flags: HelpFlagJson[];
  subcommands: CompletionChoice[];
  exitCodes: ExitCodeEntry[];
}

export interface HelpJson {
  synopsis: string;
  globalFlags: HelpFlagJson[];
  exitCodes: GlobalExitCodeEntry[];
  commands: HelpCommandJson[];
}

function toFlagJson(flag: FlagSpec): HelpFlagJson {
  return {
    name: flag.name,
    ...(flag.short ? { short: flag.short } : {}),
    ...(flag.value ? { value: flag.value } : {}),
    help: typeof flag.help === "string" ? flag.help : flag.help.join(" "),
  };
}

function visibleFlagsJson(flags: readonly FlagSpec[]): HelpFlagJson[] {
  return flags.filter((flag) => !flag.hidden).map(toFlagJson);
}

export function toCommandJson(spec: CommandSpec): HelpCommandJson {
  return {
    name: spec.name,
    summary: spec.summary,
    usage: [...spec.usage ?? [`webmux ${spec.name}`]],
    description: [...spec.description ?? []],
    flags: visibleFlagsJson(spec.flags ?? []),
    subcommands: [...spec.subcommands ?? []],
    exitCodes: [...spec.exitCodes ?? []],
  };
}

/** The whole CLI in one object: an agent learns every command from a single `webmux help --json`. */
export function buildHelpJson(): HelpJson {
  const specs: readonly CommandSpec[] = COMMANDS;
  return {
    synopsis: ROOT_SYNOPSIS,
    globalFlags: visibleFlagsJson(ROOT_FLAGS),
    exitCodes: [...EXIT_CODE_TABLE],
    commands: specs.map(toCommandJson),
  };
}

/** `webmux help [<command>] [--json]`. With a command and `--json`, prints only that command's entry. */
export function runHelpCommand(args: string[], stdout: (text: string) => void = console.log): number {
  const parsed = parseCommandArgs("help", args);
  if (!parsed) {
    stdout(getCommandUsage("help"));
    return 0;
  }
  const [name, extra] = parsed.positionals;
  if (extra) throw new CommandUsageError(`Unexpected argument: ${extra}`);
  if (name !== undefined && !isCommandName(name)) throw new CommandUsageError(`Unknown command: ${name}`);
  if (parsed.flag("json")) {
    stdout(JSON.stringify(name === undefined ? buildHelpJson() : toCommandJson(getCommandSpec(name)), null, 2));
  } else {
    stdout(name === undefined ? getRootUsage() : getCommandUsage(name));
  }
  return 0;
}
