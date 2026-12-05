import { link, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { isProcessAlive } from "./process";

export interface FileLockOptions {
  /** Give up waiting for the lock after this long. */
  timeoutMs: number;
  pollMs?: number;
  isAlive?: (pid: number) => boolean;
}

/** Run `fn` while holding an exclusive lock file, shared by every process of
 *  the same user (e.g. several webmux servers). The file holds the holder's
 *  PID, so a lock left behind by a dead process is taken over. */
export async function withFileLock<T>(path: string, fn: () => Promise<T>, opts: FileLockOptions): Promise<T> {
  await acquireFileLock(path, opts);
  try {
    return await fn();
  } finally {
    await unlink(path).catch(() => {});
  }
}

async function acquireFileLock(path: string, opts: FileLockOptions): Promise<void> {
  const isAlive = opts.isAlive ?? isProcessAlive;
  const deadline = Date.now() + opts.timeoutMs;
  await mkdir(dirname(path), { recursive: true });
  for (;;) {
    try {
      const handle = await open(path, "wx");
      await handle.writeFile(String(process.pid));
      await handle.close();
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
    }
    // An empty file is a holder that has not written its PID yet: still live.
    const holder = Number.parseInt(await readFile(path, "utf8").catch(() => ""), 10);
    if (holder > 0 && !isAlive(holder)) {
      await removeStaleLock(path, holder);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${path}${holder > 0 ? ` (held by pid ${holder})` : ""}`);
    }
    await Bun.sleep(opts.pollMs ?? 250);
  }
}

/** Remove the lock file only if it still names the dead `holder`: another waiter may
 *  already have replaced it with its own lock. Renaming it away first makes the check
 *  and the removal apply to the same file; a live lock moved by mistake is linked back
 *  (link never overwrites a lock taken in the meantime). */
async function removeStaleLock(path: string, holder: number): Promise<void> {
  const claimed = `${path}.stale-${crypto.randomUUID()}`;
  try {
    await rename(path, claimed);
  } catch {
    return;
  }
  const pid = Number.parseInt(await readFile(claimed, "utf8").catch(() => ""), 10);
  if (pid !== holder) await link(claimed, path).catch(() => {});
  await unlink(claimed).catch(() => {});
}
