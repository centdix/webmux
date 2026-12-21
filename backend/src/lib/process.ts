/** Outcome of a command run by `runWithTimeout`. */
export type ProcessResult = { timedOut: true } | { timedOut: false; exitCode: number; stdout: string; stderr: string };

/** Run a command and capture its output. It is killed after `timeoutMs`, so a hung process never stalls the caller. */
export async function runWithTimeout(
  argv: string[],
  { timeoutMs, ...options }: { timeoutMs: number; cwd?: string; env?: Record<string, string | undefined> },
): Promise<ProcessResult> {
  const proc = Bun.spawn(argv, { ...options, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const { promise: timedOut, resolve } = Promise.withResolvers<ProcessResult>();
  const timer = setTimeout(() => {
    proc.kill();
    resolve({ timedOut: true });
  }, timeoutMs);
  const completed = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then(
    ([exitCode, stdout, stderr]): ProcessResult => ({ timedOut: false, exitCode, stdout, stderr }),
  );
  try {
    return await Promise.race([completed, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** A live PID is one we can signal. `ESRCH` means "no such process" — that's
 *  the only signal we treat as "dead". Other errors (notably `EPERM` for a PID
 *  we don't own, e.g. a `sudo`-started peer) mean the process exists but we
 *  can't touch it — still alive. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as { code?: string } | null)?.code !== "ESRCH";
  }
}

/** Signal every process of a group; false when the group has no process left. */
function signalProcessGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (err: unknown) {
    if ((err as { code?: string } | null)?.code === "ESRCH") return false;
    throw err;
  }
}

async function waitForProcessGroupExit(pgid: number, timeoutMs: number, pollMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(-pgid)) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(pollMs);
  }
  return true;
}

/** SIGTERM a process group, then SIGKILL whatever is left of it after `graceMs`.
 *  Resolves true once the group is gone, false when processes survived SIGKILL. */
export async function terminateProcessGroup(
  pgid: number,
  { graceMs = 3000, pollMs = 100 }: { graceMs?: number; pollMs?: number } = {},
): Promise<boolean> {
  // Group 0 and 1 would be this process's own group and every process.
  if (!Number.isInteger(pgid) || pgid <= 1) throw new Error(`Refusing to signal process group ${pgid}`);
  if (!signalProcessGroup(pgid, "SIGTERM")) return true;
  if (await waitForProcessGroupExit(pgid, graceMs, pollMs)) return true;
  if (!signalProcessGroup(pgid, "SIGKILL")) return true;
  return await waitForProcessGroupExit(pgid, 1000, pollMs);
}

/** The foreground process group of the terminal `pid` runs on (the job an interactive shell runs), null
 *  when it cannot be read. */
export function foregroundProcessGroup(pid: number): number | null {
  const result = Bun.spawnSync(["ps", "-o", "tpgid=", "-p", String(pid)], { stdout: "pipe", stderr: "pipe" });
  const pgid = Number(result.stdout.toString().trim());
  return result.exitCode === 0 && Number.isInteger(pgid) && pgid > 1 ? pgid : null;
}

/** Stop the job the shell of a pane (pid `panePid`) runs in the foreground, such as an agent TUI, and wait
 *  for it to exit; the shell itself is left to close with its pane. False when processes survived SIGKILL. */
export async function terminatePaneJob(panePid: number): Promise<boolean> {
  const job = foregroundProcessGroup(panePid);
  return job === null || job === panePid ? true : await terminateProcessGroup(job);
}
