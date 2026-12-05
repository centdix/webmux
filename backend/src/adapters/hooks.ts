import { join } from "node:path";
import { log } from "../lib/log";
import { stripProjectEnv } from "./project-env";

export interface RunLifecycleHookInput {
  command: string;
  cwd: string;
  env: Record<string, string>;
  name: "postCreate" | "preRemove";
}

export interface LifecycleHookRunner {
  run(input: RunLifecycleHookInput): Promise<void>;
}

function buildErrorMessage(
  name: RunLifecycleHookInput["name"],
  exitCode: number,
  stdout: string,
  stderr: string,
): string {
  const output = stderr.trim() || stdout.trim();
  if (output) {
    return `${name} hook failed (exit ${exitCode}): ${output}`;
  }
  return `${name} hook failed (exit ${exitCode})`;
}

async function runQuiet(cmd: string[], cwd?: string): Promise<number | null> {
  try {
    const proc = Bun.spawn(cmd, { cwd, env: Bun.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [exitCode] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return exitCode;
  } catch {
    return null;
  }
}

async function hasDirenv(): Promise<boolean> {
  return (await runQuiet(["direnv", "version"])) === 0;
}

export class BunLifecycleHookRunner implements LifecycleHookRunner {
  private direnvAvailable: Promise<boolean> | null = null;

  private checkDirenv(): Promise<boolean> {
    this.direnvAvailable ??= hasDirenv();
    return this.direnvAvailable;
  }

  private async buildCommand(cwd: string, command: string): Promise<string[]> {
    if ((await this.checkDirenv()) && (await Bun.file(join(cwd, ".envrc")).exists())) {
      await runQuiet(["direnv", "allow"], cwd);
      return ["direnv", "exec", cwd, "bash", "-c", command];
    }
    return ["bash", "-c", command];
  }

  async run(input: RunLifecycleHookInput): Promise<void> {
    const cmd = await this.buildCommand(input.cwd, input.command);
    log.info(`[hook] ${input.name} start cwd=${input.cwd}`);
    log.debug(`[hook] ${input.name} spawning: ${cmd.join(" ")} envKeys=${Object.keys(input.env).length}`);
    const startedAt = Date.now();
    const proc = Bun.spawn(cmd, {
      cwd: input.cwd,
      env: {
        ...stripProjectEnv(Bun.env),
        ...input.env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);

    const ms = Date.now() - startedAt;
    if (stdout.trim()) log.debug(`[hook] ${input.name} stdout: ${stdout.trim()}`);
    if (stderr.trim()) log.debug(`[hook] ${input.name} stderr: ${stderr.trim()}`);

    if (exitCode === 0) {
      log.info(`[hook] ${input.name} ok exit=0 ms=${ms} cwd=${input.cwd}`);
    } else {
      log.error(
        `[hook] ${input.name} FAILED exit=${exitCode} ms=${ms} cwd=${input.cwd} stderr=${JSON.stringify(stderr.trim().slice(-500))}`,
      );
      throw new Error(buildErrorMessage(input.name, exitCode, stdout, stderr));
    }
  }
}
