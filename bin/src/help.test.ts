import { describe, expect, it } from "bun:test";
import { COMMANDS, CommandUsageError } from "./commands";
import { EXIT_CODE_TABLE } from "./exit-codes";
import { buildHelpJson, getRootUsage, runHelpCommand } from "./help";

function run(args: string[]): { code: number; output: string } {
  let output = "";
  const code = runHelpCommand(args, {
    stdout: (text) => {
      output += text;
    },
  });
  return { code, output };
}

describe("getRootUsage", () => {
  it("shows the exit code table", () => {
    expect(getRootUsage()).toContain("Exit codes:\n  0     success\n  1     command failed");
    expect(getRootUsage()).toContain("  130   interrupted");
  });
});

describe("buildHelpJson", () => {
  it("describes every command, without hidden flags, plus the global exit codes", () => {
    const help = buildHelpJson();
    expect(help.commands.map((command) => command.name)).toEqual(COMMANDS.map((command) => command.name));
    expect(help.exitCodes).toEqual([...EXIT_CODE_TABLE]);
    const add = help.commands.find((command) => command.name === "add");
    expect(add?.flags.some((flag) => flag.name === "branch")).toBe(false);
    expect(add?.flags).toContainEqual({ name: "no-focus", help: "Stay in the current tmux window (default)" });
    const service = help.commands.find((command) => command.name === "service");
    expect(service?.subcommands.map((subcommand) => subcommand.name)).toEqual([
      "install",
      "uninstall",
      "restart",
      "status",
      "logs",
    ]);
    expect(add?.flags).toContainEqual({ name: "json", help: "Print one JSON object on stdout, errors included" });
    expect(add?.json?.[0]).toContain("{ worktrees: Snapshot[] }");
    expect(help.commands.find((command) => command.name === "project")?.json).toContain(
      "default-agent: { defaultAgentId, localDefaultAgentId }",
    );
    expect(help.commands.find((command) => command.name === "serve")?.json).toBeNull();
    expect(help.globalFlags.map((flag) => flag.name)).toContain("json");
    expect(service?.flags).toContainEqual({
      name: "env",
      value: "KEY=VALUE",
      help: "Bake an environment variable into the unit (repeatable). PORT, WEBMUX_PORT, WEBMUX_PROJECT_DIR and PATH are rejected.",
    });
  });
});

describe("runHelpCommand", () => {
  it("prints the root help, one command's help, or JSON", () => {
    expect(run([]).output).toBe(getRootUsage());
    expect(run(["open"]).output).toContain("Usage:\n  webmux open <worktree>");
    expect(JSON.parse(run(["--json"]).output)).toEqual(JSON.parse(JSON.stringify(buildHelpJson())));
    expect(JSON.parse(run(["project", "--json"]).output)).toMatchObject({
      name: "project",
      usage: [
        "webmux project ls | add [<path>] | rm <prefix>",
        "webmux project default-agent <prefix> [<agent> | --reset]",
      ],
    });
  });

  it("prints JSON for the global --json given before the command", () => {
    let output = "";
    runHelpCommand(["show"], {
      json: true,
      stdout: (text) => {
        output += text;
      },
    });
    expect(JSON.parse(output)).toMatchObject({
      name: "show",
      usage: ["webmux show <worktree>"],
      json: ["Snapshot & { ports, artifacts }"],
    });
  });

  it("rejects an unknown command or an extra argument", () => {
    expect(() => run(["bogus"])).toThrow(new CommandUsageError("Unknown command: bogus"));
    expect(() => run(["open", "close"])).toThrow(new CommandUsageError("Unexpected argument: close"));
  });
});
