import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isBunVersionTooOld } from "./deps.ts";

export interface SourceUpdateRunner {
  /** Runs a command and returns its captured stdout. */
  capture: (cmd: string[], cwd: string) => { exitCode: number; stdout: string };
  /** Runs a command with inherited stdio and returns its exit code. */
  run: (cmd: string[], cwd: string) => Promise<number>;
  isGitCheckout: (root: string) => boolean;
  /** Reads the minimum Bun version from the checkout's package.json `engines.bun`. */
  minBunVersion: (root: string) => string;
  log: (message: string) => void;
}

const defaultRunner: SourceUpdateRunner = {
  capture: (cmd, cwd) => {
    const result = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "inherit" });
    return { exitCode: result.exitCode ?? 1, stdout: result.stdout.toString() };
  },
  run: (cmd, cwd) => Bun.spawn(cmd, { cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited,
  isGitCheckout: (root) => existsSync(join(root, ".git")),
  minBunVersion: (root) => JSON.parse(readFileSync(join(root, "package.json"), "utf8")).engines.bun.replace(/^>=/, ""),
  log: (message) => console.log(message),
};

const BUILD_STEPS: string[][] = [
  ["bun", "install"],
  ["bun", "run", "build"],
];

/** Updates the webmux checkout at `root`: refuses a non-git or dirty checkout,
 *  then fast-forwards it, upgrades Bun when it is older than the pulled
 *  `engines.bun`, installs dependencies and rebuilds. Returns the exit code. */
export async function updateFromSource(root: string, runner: SourceUpdateRunner = defaultRunner): Promise<number> {
  if (!runner.isGitCheckout(root)) {
    runner.log(`webmux at ${root} is not a git checkout; clone the repo and build it to use webmux update.`);
    return 1;
  }
  const status = runner.capture(["git", "status", "--porcelain"], root);
  if (status.exitCode !== 0) return status.exitCode;
  if (status.stdout.trim() !== "") {
    runner.log(`${root} has uncommitted changes; commit or stash them, then run webmux update again.`);
    return 1;
  }
  runner.log(`Updating webmux in ${root}...`);
  const pulled = await runStep(["git", "pull", "--ff-only"], root, runner);
  if (pulled !== 0) return pulled;

  const minBun = runner.minBunVersion(root);
  const bun = runner.capture(["bun", "--version"], root);
  const bunVersion = bun.stdout.trim();
  if (bun.exitCode === 0 && isBunVersionTooOld(bunVersion, minBun)) {
    runner.log(`Bun ${bunVersion} is older than ${minBun}; upgrading Bun...`);
    const upgraded = await runStep(["bun", "upgrade"], root, runner);
    if (upgraded !== 0) return upgraded;
  }

  for (const step of BUILD_STEPS) {
    const code = await runStep(step, root, runner);
    if (code !== 0) return code;
  }
  return 0;
}

async function runStep(step: string[], root: string, runner: SourceUpdateRunner): Promise<number> {
  const code = await runner.run(step, root);
  if (code !== 0) runner.log(`\`${step.join(" ")}\` failed with exit code ${code}.`);
  return code;
}
