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
