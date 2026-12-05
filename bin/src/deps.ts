import pkg from "../../package.json";
import { run, which } from "./shared.ts";
import { AGENT_ADAPTERS, AGENT_KINDS } from "../../backend/src/agents/index.ts";

export const MIN_BUN_VERSION = pkg.engines.bun.replace(/^>=/, "");

const REQUIRED_TOOLS: { tool: string; hint: string }[] = [
  { tool: "git", hint: "https://git-scm.com/downloads" },
  { tool: "bun", hint: "https://bun.sh" },
  { tool: "python3", hint: "https://www.python.org/downloads/  or  brew install python  or  sudo apt install python3" },
  { tool: "tmux", hint: "brew install tmux / sudo apt install tmux" },
];

export interface DependencyProbe {
  which: (tool: string) => boolean;
  run: (cmd: string, args: string[]) => { success: boolean; stdout: string };
}

export interface DependencyReport {
  fatal: string[];
  warnings: string[];
}

const systemProbe: DependencyProbe = {
  which,
  run: (cmd, args) => {
    const result = run(cmd, args);
    return { success: result.success, stdout: result.stdout.toString() };
  },
};

export function isBunVersionTooOld(version: string, min = MIN_BUN_VERSION): boolean {
  const [major, minor, patch] = version.split(".").map(Number);
  const [reqMajor, reqMinor, reqPatch] = min.split(".").map(Number);
  return (
    major < reqMajor ||
    (major === reqMajor && minor < reqMinor) ||
    (major === reqMajor && minor === reqMinor && patch < reqPatch)
  );
}

/** Checks the tools webmux needs: missing required tools or a too-old Bun are
 *  fatal; a missing or unauthenticated `gh` and no agent CLI are warnings. */
export function checkDependencies(probe: DependencyProbe = systemProbe): DependencyReport {
  const fatal: string[] = [];
  const warnings: string[] = [];

  for (const { tool, hint } of REQUIRED_TOOLS) {
    if (!probe.which(tool)) fatal.push(`${tool} not found (required). Install: ${hint}`);
  }

  if (probe.which("bun")) {
    const result = probe.run("bun", ["--version"]);
    const version = result.stdout.trim();
    if (result.success && isBunVersionTooOld(version)) {
      fatal.push(`Bun ${version} is too old; webmux requires Bun >= ${MIN_BUN_VERSION}. Upgrade with: bun upgrade`);
    }
  }

  if (!probe.which("gh")) {
    warnings.push("gh not found; PR and CI status are unavailable. Install: brew install gh  then  gh auth login");
  } else if (!probe.run("gh", ["auth", "status"]).success) {
    warnings.push("gh is installed but not authenticated. Run: gh auth login");
  }

  if (!AGENT_KINDS.some((kind) => probe.which(AGENT_ADAPTERS[kind].binary))) {
    const binaries = AGENT_KINDS.map((kind) => AGENT_ADAPTERS[kind].binary).join(", ");
    warnings.push(`No agent CLI found (${binaries}). Install one to run agents in worktrees.`);
  }

  return { fatal, warnings };
}

export interface DependencyLogger {
  warn: (message: string) => void;
  error: (message: string) => void;
}

const stderrLogger: DependencyLogger = {
  warn: (message) => console.error(`warning: ${message}`),
  error: (message) => console.error(`error: ${message}`),
};

/** Prints a report's warnings and fatal problems. Returns false when any problem is fatal. */
export function printDependencyReport(report: DependencyReport, logger: DependencyLogger = stderrLogger): boolean {
  for (const warning of report.warnings) logger.warn(warning);
  for (const problem of report.fatal) logger.error(problem);
  return report.fatal.length === 0;
}
