import { describe, expect, it } from "bun:test";
import {
  COMMANDS,
  CommandUsageError,
  commandWantsJson,
  formatFlagRows,
  getCommandSynopsis,
  getCommandUsage,
  parseCommandArgs,
  requireSubcommand,
  ROOT_SYNOPSIS,
  supportsJson,
} from "./commands";

describe("parseCommandArgs", () => {
  it("reads values from both --flag value and --flag=value, including dash-led values", () => {
    const parsed = parseCommandArgs("send", ["b", "--prompt", "--not-a-flag", "--preamble=x=y"]);
    expect(parsed?.positionals).toEqual(["b"]);
    expect(parsed?.string("prompt")).toBe("--not-a-flag");
    expect(parsed?.string("preamble")).toBe("x=y");
  });

  it("collects repeatable flags in order", () => {
    expect(parseCommandArgs("add", ["--env", "A=1", "--env=B=2"])?.strings("env")).toEqual(["A=1", "B=2"]);
  });

  it("rejects unknown options, `--`, grouped short flags and values on boolean flags", () => {
    for (const arg of ["--bogus", "--bogus=1", "--", "-", "-dh", "--detach=1"]) {
      expect(() => parseCommandArgs("add", [arg])).toThrow(new CommandUsageError(`Unknown option: ${arg}`));
    }
  });

  it("skips empty positional arguments but keeps empty option values", () => {
    const parsed = parseCommandArgs("send", ["", "b", "", "--prompt", ""]);
    expect(parsed?.positionals).toEqual(["b"]);
    expect(parsed?.string("prompt")).toBe("");
  });

  it("reports a missing value", () => {
    expect(() => parseCommandArgs("add", ["--base"])).toThrow(new CommandUsageError("--base requires a value"));
  });

  it("returns null for --help / -h unless an earlier argument is invalid", () => {
    expect(parseCommandArgs("list", ["--json", "-h"])).toBeNull();
    expect(parseCommandArgs("add", ["--help", "--bogus"])).toBeNull();
    expect(() => parseCommandArgs("add", ["--bogus", "--help"])).toThrow("Unknown option: --bogus");
  });

  it("throws when a parser asks for a flag the table does not declare", () => {
    expect(() => parseCommandArgs("open", ["b"])?.string("prompt")).toThrow("webmux open has no --prompt flag");
  });
});

describe("getCommandUsage", () => {
  it("lists visible flags with aligned help and hides hidden ones", () => {
    const usage = getCommandUsage("add");
    expect(usage).toContain("  --focus                  Switch tmux to the new worktree's tmux window");
    expect(usage).toContain("  --no-focus               Stay in the current tmux window (default)");
    expect(usage).toContain("  --from-linear ID         Bootstrap from a Linear issue");
    expect(usage).toContain("\n                           context, plus the branch of any linked PR");
    expect(usage).toContain("  --from-jira KEY          Start from a Jira ticket such as ENG-123");
    expect(usage).toContain("[--from-linear <issue-id> | --from-jira <key>]");
    expect(usage).not.toContain("--branch");
  });
});

describe("--json", () => {
  it("is accepted only by commands that declare a JSON output", () => {
    expect(parseCommandArgs("show", ["b", "--json"])?.flag("json")).toBe(true);
    expect(() => parseCommandArgs("update", ["--json"])).toThrow(new CommandUsageError("Unknown option: --json"));
    expect(supportsJson("list")).toBe(true);
    expect(supportsJson("serve")).toBe(false);
  });

  it("is found among a command's arguments, but not as another flag's value", () => {
    expect(commandWantsJson("list", ["--all", "--json"])).toBe(true);
    expect(commandWantsJson("send", ["b", "--prompt", "--json"])).toBe(false);
    expect(commandWantsJson("update", ["--json"])).toBe(false);
  });

  it("shows the flag and the JSON shape in the command help", () => {
    const usage = getCommandUsage("show");
    expect(usage).toContain("  --json                   Print one JSON object on stdout, errors included");
    expect(usage).toContain("JSON output (--json):\n  Snapshot & { ports, artifacts }");
  });
});

describe("formatFlagRows", () => {
  it("starts every help text in the same column, even when a label fills the minimum width", () => {
    const rows = formatFlagRows(
      [
        { name: "worktree", short: "w", value: "<worktree>", help: "Target worktree" },
        { name: "json", help: "Print JSON" },
      ],
      25,
    );
    expect(rows).toEqual(["  -w, --worktree <worktree> Target worktree", "  --json                    Print JSON"]);
  });
});

describe("getCommandUsage sections", () => {
  it("lists subcommands and command-specific exit codes", () => {
    const usage = getCommandUsage("service");
    expect(usage).toContain("Subcommands:\n  install                  Install, enable, and start the service");
    expect(usage).toContain(
      "Exit codes (see webmux --help for the shared ones):\n  1     status: the service is not loaded or not running",
    );
  });

  it("gives every command a usage line", () => {
    for (const command of COMMANDS) {
      expect(command.usage?.length ?? 0).toBeGreaterThan(0);
    }
  });
});

describe("getCommandSynopsis", () => {
  it("returns the first usage line without its inline description", () => {
    expect(getCommandSynopsis("open")).toBe("webmux open <worktree> [--focus | --no-focus]");
    expect(getCommandSynopsis("port")).toBe("webmux port get <label> [--port <n>] [--keep] [-w <worktree>]");
    expect(getCommandSynopsis("pane")).toBe("webmux pane add <label> [-w <worktree>] -- <command>...");
    expect(getCommandSynopsis(null)).toBe(ROOT_SYNOPSIS);
  });
});

describe("requireSubcommand", () => {
  const parse = (args: string[]) => {
    const parsed = parseCommandArgs("project", args);
    if (!parsed) throw new Error("expected parsed args");
    return parsed;
  };

  it("returns a declared subcommand and rejects a missing or unknown one", () => {
    expect(requireSubcommand("project", parse(["rm", "x"]))).toBe("rm");
    expect(() => requireSubcommand("project", parse([]))).toThrow(
      new CommandUsageError("Missing subcommand: ls|add|rm|default-agent"),
    );
    expect(() => requireSubcommand("project", parse(["remove"]))).toThrow(
      new CommandUsageError("Unknown project subcommand: remove"),
    );
  });
});
