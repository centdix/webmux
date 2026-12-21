import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REAL_TMUX, startE2eServer } from "./e2e-server.ts";

const originalTmuxDir = process.env.TMUX_TMPDIR;

afterEach(() => {
  if (originalTmuxDir === undefined) delete process.env.TMUX_TMPDIR;
  else process.env.TMUX_TMPDIR = originalTmuxDir;
});

describe.skipIf(!REAL_TMUX)("startE2eServer", () => {
  it("runs the server and reads its panes on the same socket when TMUX_TMPDIR moves the sockets", async () => {
    const socketDir = await mkdtemp(join(tmpdir(), "webmux-tmux-"));
    process.env.TMUX_TMPDIR = socketDir;
    const e2e = await startE2eServer("socket", async () => {});
    try {
      expect(e2e.tmuxPanes().length).toBeGreaterThan(0);
      expect(await readdir(join(socketDir, `tmux-${process.getuid?.()}`))).toHaveLength(1);
    } finally {
      await e2e.stop();
      await rm(socketDir, { recursive: true, force: true });
    }
  }, 60_000);
});
