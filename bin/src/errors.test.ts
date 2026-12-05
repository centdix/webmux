import { describe, expect, it } from "bun:test";
import { ApiError } from "@webmux/api-contract";
import { CommandUsageError } from "./commands";
import {
  ConflictError,
  formatErrorLines,
  NotFoundError,
  reportError,
  ServerUnreachableError,
  toCliError,
} from "./errors";

describe("toCliError", () => {
  it("maps typed errors to their kind and exit code", () => {
    expect(toCliError(new CommandUsageError("bad"))).toEqual({ code: 2, kind: "usage", message: "bad" });
    expect(toCliError(new NotFoundError("Worktree not found: x"))).toEqual({
      code: 3,
      kind: "not_found",
      message: "Worktree not found: x",
    });
    expect(toCliError(new ServerUnreachableError("down"))).toEqual({ code: 5, kind: "unreachable", message: "down" });
    expect(toCliError(new Error("git failed"))).toEqual({ code: 1, kind: "failed", message: "git failed" });
    expect(toCliError("weird")).toEqual({ code: 1, kind: "failed", message: "weird" });
  });

  it("maps a ConflictError to exit 4", () => {
    expect(toCliError(new ConflictError("two match"))).toEqual({ code: 4, kind: "conflict", message: "two match" });
  });

  it("maps HTTP statuses: 400 usage, 404 not found, 409 conflict, anything else failed", () => {
    expect(toCliError(new ApiError("invalid", 400))).toMatchObject({ code: 2, kind: "usage" });
    expect(toCliError(new ApiError("missing", 404))).toMatchObject({ code: 3, kind: "not_found" });
    expect(toCliError(new ApiError("dirty", 409))).toMatchObject({ code: 4, kind: "conflict", message: "dirty" });
    expect(toCliError(new ApiError("boom", 500))).toMatchObject({ code: 1, kind: "failed" });
  });

  it("reports a raw connection error as unreachable with a readable message", () => {
    const error = Object.assign(new Error("Unable to connect."), { code: "ConnectionRefused" });
    expect(toCliError(error)).toEqual({
      code: 5,
      kind: "unreachable",
      message: "Could not connect to the webmux server. Is it running?",
    });
    expect(toCliError(new TypeError("fetch failed"))).toMatchObject({ code: 5, kind: "unreachable" });
  });
});

describe("formatErrorLines", () => {
  it("adds the synopsis only to usage errors", () => {
    expect(formatErrorLines({ code: 2, kind: "usage", message: "bad" }, "webmux open <branch>")).toEqual([
      "error: bad",
      "usage: webmux open <branch>",
    ]);
    expect(formatErrorLines({ code: 3, kind: "not_found", message: "gone" }, "webmux open <branch>")).toEqual([
      "error: gone",
    ]);
  });
});

describe("reportError", () => {
  it("prints to stderr and returns the exit code", () => {
    const lines: string[] = [];
    expect(
      reportError(new CommandUsageError("Missing required argument: <worktree>"), {
        command: "close",
        stderr: (line) => lines.push(line),
      }),
    ).toBe(2);
    expect(lines).toEqual(["error: Missing required argument: <worktree>", "usage: webmux close <worktree>"]);
  });

  it("prints one JSON object on stdout with json, and nothing on stderr", () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = reportError(new NotFoundError("Worktree not found: x"), {
      command: "close",
      json: true,
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });
    expect(code).toBe(3);
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0])).toEqual({ error: { code: "not_found", message: "Worktree not found: x" } });
    expect(stderr).toEqual([]);
  });
});
