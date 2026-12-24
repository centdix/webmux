import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readShellPath } from "./shell-path";

describe("readShellPath", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "webmux-shell-path-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function readWithProfile(profile: string, timeoutMs?: number): Promise<string | null> {
    await writeFile(join(home, ".profile"), profile);
    return readShellPath({ shell: "/bin/sh", env: { HOME: home, PATH: "/usr/bin:/bin" }, timeoutMs });
  }

  it("returns the PATH set by the startup files, without what they print", async () => {
    const path = await readWithProfile('echo welcome\nexport PATH="/node/bin:$PATH"\nprintf "no newline "\n');
    expect(path?.split(":")).toContain("/node/bin");
    expect(path).not.toContain("welcome");
    expect(path).not.toContain("no newline");
  });

  it("gives up on startup files that hang, and on a missing shell", async () => {
    expect(await readWithProfile("exec sleep 60\n", 200)).toBeNull();
    expect(readShellPath({ shell: "/no/such/shell" })).toBeNull();
  });
});
