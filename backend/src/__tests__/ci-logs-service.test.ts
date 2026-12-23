import { describe, expect, it } from "bun:test";
import type { ProcessResult } from "../lib/process";
import { cleanJobLog, fetchJobLog } from "../services/ci-logs-service";

const ok = (stdout: string): ProcessResult => ({ timedOut: false, exitCode: 0, stdout, stderr: "" });
const failed = (stderr: string): ProcessResult => ({ timedOut: false, exitCode: 1, stdout: "", stderr });

function ghStub(...results: ProcessResult[]): {
  calls: { args: string[]; cwd: string | undefined }[];
  runGh: (args: string[], cwd: string | undefined) => Promise<ProcessResult>;
} {
  const calls: { args: string[]; cwd: string | undefined }[] = [];
  return {
    calls,
    runGh: async (args, cwd) => {
      calls.push({ args, cwd });
      return results[calls.length - 1];
    },
  };
}

describe("cleanJobLog", () => {
  it("drops timestamps, colors and what follows the last error", () => {
    const raw = [
      "\uFEFF2026-12-23T20:39:09.4915375Z ##[group]Run bun run check",
      "2026-12-23T20:39:10.0986745Z \x1b[31msrc/a.ts(1,2): error TS1\x1b[0m",
      "    continued without a timestamp",
      "2026-12-23T20:39:10.1096223Z ##[error]Process completed with exit code 1.",
      "2026-12-23T20:39:10.3649327Z Cleaning up orphan processes",
      "",
    ].join("\r\n");

    expect(cleanJobLog(raw)).toBe(
      [
        "##[group]Run bun run check",
        "src/a.ts(1,2): error TS1",
        "    continued without a timestamp",
        "##[error]Process completed with exit code 1.",
      ].join("\n"),
    );
  });

  it("keeps a log without errors whole", () => {
    expect(cleanJobLog("2026-12-23T20:39:09.4915375Z one\n2026-12-23T20:39:09.4915375Z two\n")).toBe("one\ntwo");
  });

  it("keeps the end of a very long log", () => {
    const log = cleanJobLog(`${"x".repeat(300_000)}\n##[error]the end`);
    expect(log.length).toBeLessThan(201_000);
    expect(log).toStartWith("[... truncated]\n");
    expect(log).toEndWith("##[error]the end");
  });
});

describe("fetchJobLog", () => {
  it("reads the job from the project's repo, whatever the server's own directory", async () => {
    const gh = ghStub(ok("boom"));

    expect(await fetchJobLog(7, undefined, "/projects/a", gh.runGh)).toEqual({ ok: true, data: "boom" });
    expect(gh.calls[0].cwd).toBe("/projects/a");
    expect(gh.calls[0].args[1]).toBe("repos/{owner}/{repo}/actions/jobs/7/logs");
  });

  it("reads the job from a linked repo", async () => {
    const gh = ghStub(ok("boom"));
    await fetchJobLog(7, "org/api", "/projects/a", gh.runGh);
    expect(gh.calls[0].args[1]).toBe("repos/org/api/actions/jobs/7/logs");
  });

  it("retries without the escape sequences flag on a gh that doesn't know it", async () => {
    const gh = ghStub(failed("unknown flag: --allow-escape-sequences"), ok("boom"));
    expect(await fetchJobLog(7, undefined, "/projects/a", gh.runGh)).toEqual({ ok: true, data: "boom" });
    expect(gh.calls[1].args).not.toContain("--allow-escape-sequences");
  });

  it("reports failures and timeouts", async () => {
    expect(await fetchJobLog(7, undefined, "/p", ghStub(failed("HTTP 404: Not Found\n")).runGh)).toEqual({
      ok: false,
      error: "HTTP 404: Not Found",
    });
    expect(await fetchJobLog(7, undefined, "/p", ghStub({ timedOut: true }).runGh)).toEqual({
      ok: false,
      error: "gh timed out",
    });
  });
});
