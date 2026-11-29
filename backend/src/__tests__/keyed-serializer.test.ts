import { describe, expect, it } from "bun:test";
import { createKeyedSerializer } from "../lib/async";

describe("createKeyedSerializer", () => {
  it("runs tasks with the same key one at a time, in call order", async () => {
    const serialize = createKeyedSerializer();
    const events: string[] = [];
    const task = (name: string) => async (): Promise<string> => {
      events.push(`${name}:start`);
      await Bun.sleep(10);
      events.push(`${name}:end`);
      return name;
    };

    const results = await Promise.all([
      serialize("repo", task("a")),
      serialize("repo", task("b")),
      serialize("repo", task("c")),
    ]);

    expect(results).toEqual(["a", "b", "c"]);
    expect(events).toEqual(["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
  });

  it("runs tasks with different keys concurrently", async () => {
    const serialize = createKeyedSerializer();
    const events: string[] = [];
    const task = (name: string) => async (): Promise<void> => {
      events.push(`${name}:start`);
      await Bun.sleep(10);
      events.push(`${name}:end`);
    };

    await Promise.all([serialize("repo-a", task("a")), serialize("repo-b", task("b"))]);

    expect(events.slice(0, 2).sort()).toEqual(["a:start", "b:start"]);
  });

  it("keeps running queued tasks after one rejects, and surfaces the rejection to its caller", async () => {
    const serialize = createKeyedSerializer();
    const failing = serialize("repo", async (): Promise<string> => {
      throw new Error("boom");
    });
    const next = serialize("repo", async (): Promise<string> => "after");

    await expect(failing).rejects.toThrow("boom");
    expect(await next).toBe("after");
  });
});
