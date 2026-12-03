import { existsSync } from "node:fs";
import { join } from "node:path";

export interface SourceUpdateRunner {
  /** Runs a command and returns its captured stdout. */
  capture: (cmd: string[], cwd: string) => { exitCode: number; stdout: string };
  /** Runs a command with inherited stdio and returns its exit code. */
  run: (cmd: string[], cwd: string) => Promise<number>;
  isGitCheckout: (root: string) => boolean;
  log: (message: string) => void;
}

const defaultRunner: SourceUpdateRunner = {
  capture: (cmd, cwd) => {
    const result = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "inherit" });
    return { exitCode: result.exitCode, stdout: result.stdout.toString() };
  },
  run: (cmd, cwd) => Bun.spawn(cmd, { cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited,
  isGitCheckout: (root) => existsSync(join(root, ".git")),
  log: (message) => console.log(message),
};

const BUILD_STEPS: string[][] = [
  ["git", "pull", "--ff-only"],
  ["bun", "install"],
  ["bun", "run", "build"],
];

/** Updates the webmux checkout at `root`: refuses a non-git or dirty checkout,
 *  then fast-forwards it, installs dependencies and rebuilds. Returns the exit code. */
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
  for (const step of BUILD_STEPS) {
    const code = await runner.run(step, root);
    if (code !== 0) {
      runner.log(`\`${step.join(" ")}\` failed with exit code ${code}.`);
      return code;
    }
  }
  return 0;
}
