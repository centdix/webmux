import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectCache } from "./project-cache.svelte";

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("ProjectCache", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads each project once and keeps the values apart", async () => {
    const load = vi.fn(async (project: string) => `config of ${project}`);
    const cache = new ProjectCache(load, { maxAgeMs: Infinity });

    cache.ensure("alpha");
    cache.ensure("beta");
    cache.ensure("alpha");
    await flush();

    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.get("alpha")).toBe("config of alpha");
    expect(cache.get("beta")).toBe("config of beta");
    expect(cache.get("gamma")).toBeUndefined();
  });

  it("reloads after maxAge or an invalidate, and not after a fresh failure", async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const load = vi
      .fn<(project: string) => Promise<number>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(1);
    const cache = new ProjectCache(load, { maxAgeMs: 1000, onError });

    cache.ensure("alpha");
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith("alpha", expect.any(Error));
    cache.ensure("alpha");
    expect(load).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    cache.ensure("alpha");
    expect(load).toHaveBeenCalledTimes(2);

    cache.invalidate("alpha");
    cache.ensure("alpha");
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("tells a failed load from a value, keeps the value loaded before it, and forgets the error once a retry works", async () => {
    const load = vi
      .fn<(project: string) => Promise<number>>()
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(2);
    const cache = new ProjectCache(load, { maxAgeMs: Infinity });

    cache.ensure("alpha");
    expect(cache.isLoading("alpha")).toBe(true);
    await flush();
    expect([cache.get("alpha"), cache.errorOf("alpha"), cache.isLoading("alpha")]).toEqual([1, null, false]);

    cache.reload("alpha");
    await flush();
    expect([cache.get("alpha"), cache.errorOf("alpha"), cache.isLoading("alpha")]).toEqual([1, "boom", false]);
    expect(cache.errorOf("beta")).toBeNull();

    cache.reload("alpha");
    expect([cache.errorOf("alpha"), cache.isLoading("alpha")]).toEqual(["boom", true]);
    await flush();
    expect([cache.get("alpha"), cache.errorOf("alpha"), cache.isLoading("alpha")]).toEqual([2, null, false]);
  });

  it("ignores the failure of a load that a newer one or a delete replaced", async () => {
    const rejects: Array<(reason: Error) => void> = [];
    const load = vi
      .fn<(project: string) => Promise<string>>()
      .mockImplementationOnce(() => new Promise((_, reject) => rejects.push(reject)))
      .mockResolvedValueOnce("fresh")
      .mockImplementationOnce(() => new Promise((_, reject) => rejects.push(reject)));
    const cache = new ProjectCache(load, { maxAgeMs: Infinity });

    cache.ensure("alpha");
    cache.reload("alpha");
    cache.ensure("beta");
    cache.delete("beta");
    await flush();
    for (const reject of rejects) reject(new Error("late"));
    await flush();

    expect(cache.get("alpha")).toBe("fresh");
    expect([cache.errorOf("alpha"), cache.errorOf("beta")]).toEqual([null, null]);
    expect([cache.isLoading("alpha"), cache.isLoading("beta")]).toEqual([false, false]);
  });

  it("keeps the newest load when an older one resolves after it", async () => {
    let resolveStale!: (value: string) => void;
    const load = vi
      .fn<(project: string) => Promise<string>>()
      .mockReturnValueOnce(new Promise((resolve) => (resolveStale = resolve)))
      .mockResolvedValueOnce("fresh");
    const cache = new ProjectCache(load, { maxAgeMs: Infinity });

    cache.ensure("alpha");
    cache.invalidate("alpha");
    cache.ensure("alpha");
    await flush();
    resolveStale("stale");
    await flush();

    expect(cache.get("alpha")).toBe("fresh");
  });

  it("update during an in-flight load wins", async () => {
    let resolveStale!: (value: { agents: number }) => void;
    const load = vi
      .fn<(project: string) => Promise<{ agents: number }>>()
      .mockResolvedValueOnce({ agents: 1 })
      .mockReturnValueOnce(new Promise((resolve) => (resolveStale = resolve)));
    const cache = new ProjectCache(load, { maxAgeMs: Infinity });

    cache.ensure("alpha");
    await flush();
    cache.invalidate("alpha");
    cache.ensure("alpha");
    cache.update("alpha", () => ({ agents: 5 }));
    resolveStale({ agents: 1 });
    await flush();

    expect(cache.get("alpha")).toEqual({ agents: 5 });
    expect(cache.isLoading("alpha")).toBe(false);
  });

  it("reloads only the projects already loaded", async () => {
    let version = 1;
    const load = vi.fn(async (project: string) => `${project} v${version}`);
    const cache = new ProjectCache(load, { maxAgeMs: Infinity });
    cache.ensure("alpha");
    await flush();

    version = 2;
    cache.reloadLoaded();
    await flush();

    expect(load.mock.calls.map(([project]) => project)).toEqual(["alpha", "alpha"]);
    expect(cache.get("alpha")).toBe("alpha v2");
    expect(cache.get("beta")).toBeUndefined();
  });

  it("reloads a project whose first load is still in flight", async () => {
    let version = 1;
    const resolvers: Array<() => void> = [];
    const load = vi.fn((project: string) => {
      const value = `${project} v${version}`;
      return new Promise<string>((resolve) => resolvers.push(() => resolve(value)));
    });
    const cache = new ProjectCache(load, { maxAgeMs: Infinity });
    cache.ensure("alpha");

    version = 2;
    cache.reloadLoaded();
    for (const resolve of resolvers) resolve();
    await flush();

    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.get("alpha")).toBe("alpha v2");
  });

  it("updates a loaded value in place", async () => {
    const cache = new ProjectCache(async () => ({ agents: 1 }), { maxAgeMs: Infinity });
    cache.update("alpha", (value) => ({ agents: value.agents + 1 }));
    expect(cache.get("alpha")).toBeUndefined();

    cache.ensure("alpha");
    await flush();
    cache.update("alpha", (value) => ({ agents: value.agents + 1 }));

    expect(cache.get("alpha")).toEqual({ agents: 2 });
  });

  it("forgets a deleted project, dropping its load in flight", async () => {
    let resolveLoad: (value: string) => void = () => {};
    const load = vi.fn((project: string) =>
      project === "beta" ? new Promise<string>((resolve) => (resolveLoad = resolve)) : Promise.resolve(project),
    );
    const cache = new ProjectCache(load, { maxAgeMs: Infinity });
    cache.ensure("alpha");
    cache.ensure("beta");
    await flush();

    cache.delete("alpha");
    cache.delete("beta");
    resolveLoad("beta");
    await flush();

    expect(cache.get("alpha")).toBeUndefined();
    expect(cache.get("beta")).toBeUndefined();
    cache.ensure("alpha");
    expect(load).toHaveBeenCalledTimes(3);
  });
});
