import { afterEach, describe, expect, it } from "bun:test";
import type { ProjectInitState } from "@webmux/api-contract";
import { awaitProjectSetup, formatProjectTable, parseProjectArgs, runProjectCommand } from "./project-commands";
import { CommandUsageError } from "./shared";

describe("parseProjectArgs", () => {
  it("returns null (help) for --help", () => {
    expect(parseProjectArgs(["--help"])).toBeNull();
    expect(parseProjectArgs(["-h"])).toBeNull();
    expect(parseProjectArgs(["rm", "--help"])).toBeNull();
  });

  it("requires a subcommand", () => {
    expect(() => parseProjectArgs([])).toThrow(new CommandUsageError("Missing subcommand: ls|add|rm"));
  });

  it("parses ls", () => {
    expect(parseProjectArgs(["ls"])).toEqual({ subcommand: "ls" });
  });

  it("rejects extra args to ls", () => {
    expect(() => parseProjectArgs(["ls", "extra"])).toThrow(new CommandUsageError("Unexpected argument: extra"));
  });

  it("parses add with a path and defaults to the current dir", () => {
    expect(parseProjectArgs(["add", "/code/foo"])).toEqual({ subcommand: "add", path: "/code/foo" });
    expect(parseProjectArgs(["add"])).toEqual({ subcommand: "add", path: "." });
  });

  it("rejects extra args to add", () => {
    expect(() => parseProjectArgs(["add", "/a", "/b"])).toThrow(new CommandUsageError("Unexpected argument: /b"));
  });

  it("parses rm with a prefix", () => {
    expect(parseProjectArgs(["rm", "my-service"])).toEqual({ subcommand: "rm", prefix: "my-service" });
  });

  it("requires a prefix for rm", () => {
    expect(() => parseProjectArgs(["rm"])).toThrow(new CommandUsageError("Missing required argument: <prefix>"));
  });

  it("rejects unknown subcommands, the dropped list/remove aliases and unknown options", () => {
    for (const subcommand of ["frobnicate", "list", "remove"]) {
      expect(() => parseProjectArgs([subcommand])).toThrow(new CommandUsageError(`Unknown project subcommand: ${subcommand}`));
    }
    expect(() => parseProjectArgs(["ls", "--bogus"])).toThrow(new CommandUsageError("Unknown option: --bogus"));
  });
});

function initState(over: Partial<ProjectInitState>): ProjectInitState {
  return { path: "/repo/a", phase: "creating_config", prefix: null, name: null, error: null, ...over };
}

describe("awaitProjectSetup", () => {
  it("logs each phase once and resolves with the ready state", async () => {
    const logs: string[] = [];
    const frames: ProjectInitState[][] = [
      [initState({ phase: "creating_config" })],
      [initState({ phase: "creating_config" })], // unchanged → not logged again
      [initState({ phase: "analyzing" })],
      [initState({ phase: "ready", prefix: "a", name: "A" })],
    ];
    let i = 0;

    const ready = await awaitProjectSetup("/repo/a", {
      poll: async () => frames[Math.min(i++, frames.length - 1)],
      sleep: async () => {},
      log: (m) => logs.push(m),
    });

    expect(ready).toMatchObject({ phase: "ready", prefix: "a", name: "A" });
    expect(logs).toEqual([
      "  Creating .webmux.yaml…",
      "  Analyzing project structure…",
    ]);
  });

  it("throws with the server error when setup fails", async () => {
    await expect(
      awaitProjectSetup("/repo/a", {
        poll: async () => [initState({ phase: "failed", error: "no git" })],
        sleep: async () => {},
        log: () => {},
      }),
    ).rejects.toThrow("no git");
  });

  it("throws on timeout when the job never appears", async () => {
    let clock = 0;
    await expect(
      awaitProjectSetup("/repo/a", {
        poll: async () => [],
        sleep: async () => { clock += 1000; },
        now: () => clock,
        timeoutMs: 1500,
        log: () => {},
      }),
    ).rejects.toThrow("timed out");
  });
});

describe("formatProjectTable", () => {
  it("prints a header and tab-separated columns without glyphs", () => {
    expect(formatProjectTable([
      { prefix: "web", name: "Web", path: "/code/web", active: true },
      { prefix: "api", name: "API", path: "/code/api", active: false },
    ])).toEqual(["prefix\tname\tpath\tactive", "web\tWeb\t/code/web\ttrue", "api\tAPI\t/code/api\tfalse"]);
  });
});

describe("runProjectCommand --json", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const run = async (args: string[], respond: (call: string) => Response) => {
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => respond(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`),
      { preconnect: globalThis.fetch.preconnect },
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runProjectCommand(args, 5111, { json: true, stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) });
    return { code, stdout, stderr };
  };

  it("prints the projects as one JSON object", async () => {
    const projects = [{ prefix: "web", name: "Web", path: "/code/web", active: true }];
    const { code, stdout, stderr } = await run(["ls"], () => Response.json({ projects }));
    expect(code).toBe(0);
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0])).toEqual({ projects });
    expect(stderr).toEqual([]);
  });

  it("prints the command help as JSON for --help", async () => {
    const { code, stdout } = await run(["--help"], () => Response.json({}));
    expect(code).toBe(0);
    expect(JSON.parse(stdout[0])).toMatchObject({ name: "project" });
  });

  it("prints the removed prefix", async () => {
    const { code, stdout } = await run(["rm", "web"], () => Response.json({ ok: true }));
    expect(code).toBe(0);
    expect(JSON.parse(stdout[0])).toEqual({ removed: "web" });
  });

  it("prints a failure as a JSON error on stdout", async () => {
    const { code, stdout, stderr } = await run(["rm", "nope"], () => Response.json({ error: "Project not found" }, { status: 404 }));
    expect(code).toBe(3);
    expect(JSON.parse(stdout[0])).toEqual({ error: { code: "not_found", message: "Project not found" } });
    expect(stderr).toEqual([]);
  });
});
