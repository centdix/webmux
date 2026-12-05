import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectApi, ProjectWorktreeSnapshot } from "@webmux/api-contract";
import {
  CommandUsageError,
  ConflictError,
  findWorktree,
  findWorktreeOrNull,
  formatServerError,
  NotFoundError,
  resolveServedProjectPrefix,
  ServerUnreachableError,
  toServerError,
  waitForWorktree,
} from "./shared";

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
    const err = Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), {
      code: "ConnectionRefused",
    });
    expect(formatServerError(err, 5111)).toBe("Could not connect to webmux server on port 5111. Is it running?");
  });

  test("translates what fetch really throws for a refused connection", async () => {
    const error = await fetch("http://127.0.0.1:1/").then(
      () => null,
      (e: unknown) => e,
    );
    expect(formatServerError(error, 1)).toBe("Could not connect to webmux server on port 1. Is it running?");
  });

  test("does not mistake a branch name containing 'fetch' for a connection failure", () => {
    expect(formatServerError(new Error("Worktree not found: fix/prefetch-cache"), 5111)).toBe(
      "Worktree not found: fix/prefetch-cache",
    );
  });

  test("leaves unrelated errors untouched", () => {
    expect(formatServerError(new Error("Linear team not found"), 5111)).toBe("Linear team not found");
  });
});

describe("toServerError", () => {
  test("turns a connection failure into a ServerUnreachableError naming the port", () => {
    const error = toServerError(new TypeError("fetch failed"), 5112);
    expect(error).toBeInstanceOf(ServerUnreachableError);
    if (error instanceof Error)
      expect(error.message).toBe("Could not connect to webmux server on port 5112. Is it running?");
  });

  test("leaves every other error untouched", () => {
    const usage = new CommandUsageError("bad");
    expect(toServerError(usage, 5111)).toBe(usage);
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

describe("waitForWorktree", () => {
  const snapshot = (ids: string[]) => ({ worktrees: ids.map((id) => ({ id })), pendingCreations: [] });
  const apiWith = (fetchProject: () => Promise<unknown>) => ({ fetchProject }) as unknown as ProjectApi;
  const found = ({ worktree }: { worktree: { id: string } | null }) => worktree?.id ?? null;

  test("resolves null once the timeout passes", async () => {
    const api = apiWith(async () => snapshot([]));
    expect(await waitForWorktree(api, "wt", found as never, { intervalMs: 1, timeoutMs: 20 })).toBeNull();
  });

  test("stops polling when aborted", async () => {
    let polls = 0;
    const controller = new AbortController();
    const api = apiWith(async () => {
      if (++polls === 2) controller.abort();
      return snapshot([]);
    });
    expect(await waitForWorktree(api, "wt", found as never, { intervalMs: 1, signal: controller.signal })).toBeNull();
    expect(polls).toBe(2);
  });

  test("retries after a failed poll", async () => {
    let polls = 0;
    const api = apiWith(async () => {
      if (++polls === 1) throw new Error("busy");
      return snapshot(["wt"]);
    });
    expect(await waitForWorktree(api, "wt", found as never, { intervalMs: 1, timeoutMs: 1000 })).toBe("wt");
    expect(polls).toBe(2);
  });
});

describe("findWorktree", () => {
  const apiOf = (worktrees: Array<Pick<ProjectWorktreeSnapshot, "id" | "branch">>): ProjectApi =>
    ({ fetchWorktrees: async () => ({ worktrees }) }) as unknown as ProjectApi;
  const api = apiOf([
    { id: "wt_1", branch: "feature/a" },
    { id: "wt_2", branch: "feature/b" },
    { id: "wt_3", branch: "shared" },
    { id: "wt_4", branch: "shared" },
  ]);

  test("matches a worktree id", async () => {
    expect((await findWorktree(api, "wt_2")).branch).toBe("feature/b");
  });

  test("matches a branch name", async () => {
    expect((await findWorktree(api, "feature/a")).id).toBe("wt_1");
  });

  test("prefers an id over a branch of the same name", async () => {
    const tricky = apiOf([
      { id: "wt_1", branch: "x" },
      { id: "x", branch: "y" },
    ]);
    expect((await findWorktree(tricky, "x")).branch).toBe("y");
  });

  test("passes an id through when its branch is shared", async () => {
    expect((await findWorktree(api, "wt_4")).id).toBe("wt_4");
  });

  test("throws a ConflictError listing the ids when several share the branch", async () => {
    const error = await findWorktree(api, "shared").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictError);
    expect((error as Error).message).toContain("wt_3, wt_4");
  });

  test("throws a NotFoundError for no match, and null from the OrNull variant", async () => {
    await expect(findWorktree(api, "nope")).rejects.toBeInstanceOf(NotFoundError);
    expect(await findWorktreeOrNull(api, "nope")).toBeNull();
  });
});
