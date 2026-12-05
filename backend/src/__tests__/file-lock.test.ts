import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

  it("times out while a live process holds the lock", async () => {
    const path = join(dir, "d.lock");
    await writeFile(path, String(process.pid));
    await expect(withFileLock(path, async () => "never", { timeoutMs: 50, pollMs: 5 })).rejects.toThrow(
      `held by pid ${process.pid}`,
    );
  });
});
