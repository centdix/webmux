import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileLock } from "../lib/file-lock";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "webmux-file-lock-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("withFileLock", () => {
  it("runs holders one at a time and releases the file", async () => {
    const path = join(dir, "nested", "a.lock");
    let inside = 0;
    let maxInside = 0;
    const holder = (id: string) =>
      withFileLock(
        path,
        async () => {
          inside++;
          maxInside = Math.max(maxInside, inside);
          await Bun.sleep(30);
          inside--;
          return id;
        },
        { timeoutMs: 5_000, pollMs: 5 },
      );
    expect(await Promise.all([holder("a"), holder("b"), holder("c")])).toEqual(["a", "b", "c"]);
    expect(maxInside).toBe(1);
    expect(await Bun.file(path).exists()).toBe(false);
  });

  it("releases the lock when the holder throws", async () => {
    const path = join(dir, "b.lock");
    await expect(
      withFileLock(
        path,
        async () => {
          throw new Error("boom");
        },
        { timeoutMs: 1_000 },
      ),
    ).rejects.toThrow("boom");
    expect(await withFileLock(path, async () => "next", { timeoutMs: 1_000 })).toBe("next");
  });

  it("takes over a lock left by a dead process", async () => {
    const path = join(dir, "c.lock");
    await writeFile(path, "999999");
    const result = await withFileLock(path, async () => "took over", {
      timeoutMs: 1_000,
      isAlive: (pid) => pid !== 999999,
    });
    expect(result).toBe("took over");
  });

  it("does not remove a lock another waiter took over from the same dead process", async () => {
    const path = join(dir, "e.lock");
    await writeFile(path, "999999");
    let otherWaiterTookOver = false;
    const isAlive = (pid: number): boolean => {
      // Between this waiter's PID check and its unlink, another waiter removes the
      // stale file and takes the lock for itself (live pid 4242).
      if (pid === 999999 && !otherWaiterTookOver) {
        otherWaiterTookOver = true;
        unlinkSync(path);
        writeFileSync(path, "4242");
      }
      return pid !== 999999;
    };
    await expect(withFileLock(path, async () => "both hold it", { timeoutMs: 50, pollMs: 5, isAlive })).rejects.toThrow(
      "held by pid 4242",
    );
    expect(await Bun.file(path).text()).toBe("4242");
    expect(await readdir(dir)).toEqual(["e.lock"]);
  });

  it("times out while a live process holds the lock", async () => {
    const path = join(dir, "d.lock");
    await writeFile(path, String(process.pid));
    await expect(withFileLock(path, async () => "never", { timeoutMs: 50, pollMs: 5 })).rejects.toThrow(
      `held by pid ${process.pid}`,
    );
  });
});
