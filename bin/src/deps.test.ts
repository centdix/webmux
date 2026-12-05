import { describe, expect, it } from "bun:test";
import {
  checkDependencies,
  isBunVersionTooOld,
  MIN_BUN_VERSION,
  printDependencyReport,
  type DependencyProbe,
} from "./deps.ts";

function probe(opts: { installed: string[]; bunVersion?: string; ghAuthed?: boolean }): DependencyProbe {
  return {
    which: (tool) => opts.installed.includes(tool),
    run: (cmd, args) => {
      if (cmd === "bun" && args[0] === "--version") return { success: true, stdout: `${opts.bunVersion ?? "1.4.5"}\n` };
      if (cmd === "gh" && args.join(" ") === "auth status") return { success: opts.ghAuthed ?? true, stdout: "" };
      throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
    },
  };
}

const ALL = ["git", "bun", "python3", "tmux", "gh", "claude"];

describe("checkDependencies", () => {
  it("reports nothing when everything is installed", () => {
    expect(checkDependencies(probe({ installed: ALL }))).toEqual({ fatal: [], warnings: [] });
  });

  it("makes each missing required tool fatal, with an install hint", () => {
    const report = checkDependencies(probe({ installed: ["bun", "gh", "claude"] }));
    expect(report.fatal).toHaveLength(3);
    expect(report.fatal[0]).toStartWith("git not found (required). Install: ");
    expect(report.fatal[1]).toStartWith("python3 not found");
    expect(report.fatal[2]).toStartWith("tmux not found");
    expect(report.warnings).toEqual([]);
  });

  it("makes a too-old Bun fatal", () => {
    const report = checkDependencies(probe({ installed: ALL, bunVersion: "1.4.4" }));
    expect(report.fatal).toEqual(["Bun 1.4.4 is too old; webmux requires Bun >= 1.4.5. Upgrade with: bun upgrade"]);
  });

  it("skips the Bun version check when bun is missing", () => {
    const report = checkDependencies(probe({ installed: ALL.filter((t) => t !== "bun"), bunVersion: "0.1.0" }));
    expect(report.fatal).toHaveLength(1);
    expect(report.fatal[0]).toStartWith("bun not found");
  });

  it("warns when gh is missing", () => {
    const report = checkDependencies(probe({ installed: ALL.filter((t) => t !== "gh") }));
    expect(report.fatal).toEqual([]);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toStartWith("gh not found");
  });

  it("warns when gh is not authenticated", () => {
    const report = checkDependencies(probe({ installed: ALL, ghAuthed: false }));
    expect(report.warnings).toEqual(["gh is installed but not authenticated. Run: gh auth login"]);
  });

  it("warns when no agent CLI is installed", () => {
    const report = checkDependencies(probe({ installed: ALL.filter((t) => t !== "claude") }));
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toStartWith("No agent CLI found (claude, codex");
  });

  it("accepts any agent CLI", () => {
    const report = checkDependencies(probe({ installed: [...ALL.filter((t) => t !== "claude"), "codex"] }));
    expect(report.warnings).toEqual([]);
  });
});

describe("isBunVersionTooOld", () => {
  it("defaults to package.json engines.bun", () => {
    expect(MIN_BUN_VERSION).toBe("1.4.5");
    expect(isBunVersionTooOld("1.4.4")).toBe(true);
    expect(isBunVersionTooOld("1.4.5")).toBe(false);
  });

  it("compares major, minor and patch", () => {
    expect(isBunVersionTooOld("1.3.5", "1.3.5")).toBe(false);
    expect(isBunVersionTooOld("1.3.10", "1.3.5")).toBe(false);
    expect(isBunVersionTooOld("1.4.0", "1.3.5")).toBe(false);
    expect(isBunVersionTooOld("2.0.0", "1.3.5")).toBe(false);
    expect(isBunVersionTooOld("1.3.4", "1.3.5")).toBe(true);
    expect(isBunVersionTooOld("1.2.99", "1.3.5")).toBe(true);
    expect(isBunVersionTooOld("0.9.9", "1.3.5")).toBe(true);
  });
});

describe("printDependencyReport", () => {
  it("prints warnings and fatal problems and returns whether it can proceed", () => {
    const lines: string[] = [];
    const logger = { warn: (m: string) => lines.push(`W ${m}`), error: (m: string) => lines.push(`E ${m}`) };
    expect(printDependencyReport({ fatal: [], warnings: ["w1"] }, logger)).toBe(true);
    expect(printDependencyReport({ fatal: ["f1"], warnings: ["w2"] }, logger)).toBe(false);
    expect(lines).toEqual(["W w1", "W w2", "E f1"]);
  });
});
