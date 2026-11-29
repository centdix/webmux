import { describe, expect, it } from "bun:test";
import { CommandUsageError, getCommandUsage, parseCommandArgs } from "./commands";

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
    expect(parseCommandArgs("list", ["--all", "-h"])).toBeNull();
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
    expect(usage).toContain("  -d, --detach             Create worktree without switching to it");
    expect(usage).toContain("  --from-linear ID         Bootstrap from a Linear issue");
    expect(usage).toContain("\n                           context, plus the branch of any linked PR");
    expect(usage).not.toContain("--branch");
  });
});
