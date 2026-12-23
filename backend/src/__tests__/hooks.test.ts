import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunLifecycleHookRunner } from "../adapters/hooks";

const originalPort = process.env.PORT;

afterEach(() => {
  if (originalPort === undefined) delete process.env.PORT;
  else process.env.PORT = originalPort;
});

describe("BunLifecycleHookRunner", () => {
  it("does not pass webmux's own PORT to hooks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webmux-hook-"));
    process.env.PORT = "5111";
    try {
      await new BunLifecycleHookRunner().run({
        name: "postCreate",
        command: "printf '%s' \"${PORT-unset}\" > port.txt",
        cwd: dir,
        env: { WEBMUX_WORKTREE_ID: "wt-1" },
      });
      expect(readFileSync(join(dir, "port.txt"), "utf8")).toBe("unset");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the event loop free while direnv allow runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "webmux-hook-direnv-"));
    const binDir = mkdtempSync(join(tmpdir(), "webmux-fake-direnv-"));
    const originalPath = process.env.PATH;
    const fake = join(binDir, "direnv");
    writeFileSync(
      fake,
      '#!/bin/sh\ncase "$1" in\n  allow) [ -e "$(dirname "$0")/slow" ] && sleep 0.3; touch "$(dirname "$0")/allowed" ;;\n  exec) shift 2; exec "$@" ;;\nesac\n',
    );
    chmodSync(fake, 0o755);
    writeFileSync(join(dir, ".envrc"), "");
    process.env.PATH = `${binDir}:${originalPath ?? ""}`;
    try {
      const runner = new BunLifecycleHookRunner();
      const input = { name: "postCreate" as const, command: "true", cwd: dir, env: {} };
      await runner.run(input); // untimed warm-up spawn

      // A blocking spawnSync runs `direnv allow` to completion before this timer can fire.
      const marker = join(binDir, "allowed");
      rmSync(marker, { force: true });
      writeFileSync(join(binDir, "slow"), "");
      let allowFinishedBeforeTimer: boolean | undefined;
      setTimeout(() => {
        allowFinishedBeforeTimer = existsSync(marker);
      }, 50);
      const pending = runner.run(input);
      expect(pending).toBeInstanceOf(Promise);
      await pending;
      expect(allowFinishedBeforeTimer).toBe(false);
    } finally {
      process.env.PATH = originalPath;
      rmSync(dir, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});
