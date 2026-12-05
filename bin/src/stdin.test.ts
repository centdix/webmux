import { describe, expect, it } from "bun:test";
import { CommandUsageError } from "./commands";
import { resolveStdinValues } from "./stdin";

describe("resolveStdinValues", () => {
  it("replaces - with stdin minus one trailing newline and leaves other values alone", async () => {
    expect(
      await resolveStdinValues({ prompt: "-", preamble: "hi", extra: undefined }, async () => "line 1\nline 2\n\n"),
    ).toEqual({ prompt: "line 1\nline 2\n", preamble: "hi", extra: undefined });
  });

  it("does not read stdin when no option asks for it", async () => {
    const values = { prompt: "text" };
    expect(
      await resolveStdinValues(values, async () => {
        throw new Error("read");
      }),
    ).toEqual(values);
  });

  it("rejects two options reading stdin", async () => {
    await expect(resolveStdinValues({ prompt: "-", preamble: "-" }, async () => "x")).rejects.toThrow(
      new CommandUsageError("Only one option can read stdin: --prompt and --preamble are both -"),
    );
  });

  it("rejects blank stdin, naming the option", async () => {
    await expect(resolveStdinValues({ preamble: "-" }, async () => "\n")).rejects.toThrow(
      new CommandUsageError("--preamble cannot be empty"),
    );
  });
});
