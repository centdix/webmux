import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandUsageError, formatServerError, resolveServedProjectPrefix } from "./shared";

describe("formatServerError", () => {
  test("passes HTTP errors through untouched", () => {
    expect(formatServerError(new Error("HTTP 404: not found"), 5111)).toBe("HTTP 404: not found");
  });

  test("translates legacy 'fetch failed' TypeErrors", () => {
    expect(formatServerError(new TypeError("fetch failed"), 5111)).toBe(
      "Could not connect to webmux server on port 5111. Is it running?",
    );
  });

  test("translates Bun's ConnectionRefused errors", () => {
    // Bun throws this (code ConnectionRefused) when nothing is listening on the
    // port — e.g. `webmux oneshot` with no `webmux serve`.
    const err = Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });
    expect(formatServerError(err, 5111)).toBe(
      "Could not connect to webmux server on port 5111. Is it running?",
    );
  });

  test("translates what fetch really throws for a refused connection", async () => {
    const error = await fetch("http://127.0.0.1:1/").then(() => null, (e: unknown) => e);
    expect(formatServerError(error, 1)).toBe("Could not connect to webmux server on port 1. Is it running?");
  });

  test("does not mistake a branch name containing 'fetch' for a connection failure", () => {
    expect(formatServerError(new Error("Worktree not found: fix/prefetch-cache"), 5111)).toBe("Worktree not found: fix/prefetch-cache");
  });

  test("leaves unrelated errors untouched", () => {
    expect(formatServerError(new Error("Linear team not found"), 5111)).toBe("Linear team not found");
  });
});

describe("resolveServedProjectPrefix", () => {
  test("throws a clear usage error when run outside any git repository", async () => {
    // A non-git cwd can't be mapped to a served project, and the per-project
    // routes only exist under /api/projects/<prefix> — so there is nothing to
    // target. Surface the actionable message instead.
    const dir = await mkdtemp(join(tmpdir(), "webmux-nogit-"));
    let error: unknown;
    try {
      await resolveServedProjectPrefix(5111, dir);
    } catch (caught) {
      error = caught;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(error).toBeInstanceOf(CommandUsageError);
    if (error instanceof Error) expect(error.message).toMatch(/git repository/i);
  });
});
