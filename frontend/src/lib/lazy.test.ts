import { describe, expect, it, vi } from "vitest";
import { lazyDefault } from "./lazy";

describe("lazyDefault", () => {
  it("shares one in-flight import", async () => {
    const importer = vi.fn(() => Promise.resolve({ default: "mod" }));
    const load = lazyDefault(importer);
    const [a, b] = await Promise.all([load(), load()]);
    expect(a).toBe("mod");
    expect(b).toBe("mod");
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it("caches the result after it resolved", async () => {
    const importer = vi.fn(() => Promise.resolve({ default: 42 }));
    const load = lazyDefault(importer);
    await load();
    await load();
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it("retries after a failure", async () => {
    const importer = vi
      .fn<() => Promise<{ default: string }>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ default: "ok" });
    const load = lazyDefault(importer);
    await expect(load()).rejects.toThrow("boom");
    await expect(load()).resolves.toBe("ok");
    expect(importer).toHaveBeenCalledTimes(2);
  });
});
