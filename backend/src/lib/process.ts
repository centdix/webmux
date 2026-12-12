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
