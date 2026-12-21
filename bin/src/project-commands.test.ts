import { afterEach, describe, expect, it } from "bun:test";
import { formatProjectTable, parseProjectArgs, runProjectCommand } from "./project-commands";
import { CommandUsageError } from "./shared";

describe("parseProjectArgs", () => {
  it("returns null (help) for --help", () => {
    expect(parseProjectArgs(["--help"])).toBeNull();
    expect(parseProjectArgs(["-h"])).toBeNull();
    expect(parseProjectArgs(["rm", "--help"])).toBeNull();
  });

  it("requires a subcommand", () => {
    expect(() => parseProjectArgs([])).toThrow(new CommandUsageError("Missing subcommand: ls|add|rm|default-agent"));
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

  it("parses show, set, and reset for the default agent", () => {
    expect(parseProjectArgs(["default-agent", "web"])).toEqual({ subcommand: "default-agent", prefix: "web" });
    expect(parseProjectArgs(["default-agent", "web", "codex"])).toEqual({
      subcommand: "default-agent",
      prefix: "web",
      agent: "codex",
    });
    expect(parseProjectArgs(["default-agent", "web", "--reset"])).toEqual({
      subcommand: "default-agent",
      prefix: "web",
      agent: null,
    });
    expect(() => parseProjectArgs(["default-agent", "web", "codex", "--reset"])).toThrow(
      "Cannot pass both <agent> and --reset",
    );
  });

  it("rejects unknown subcommands, the dropped list/remove aliases and unknown options", () => {
    for (const subcommand of ["frobnicate", "list", "remove"]) {
      expect(() => parseProjectArgs([subcommand])).toThrow(
        new CommandUsageError(`Unknown project subcommand: ${subcommand}`),
      );
    }
    expect(() => parseProjectArgs(["ls", "--bogus"])).toThrow(new CommandUsageError("Unknown option: --bogus"));
  });
});

describe("formatProjectTable", () => {
  it("prints a header and tab-separated columns without glyphs", () => {
    expect(
      formatProjectTable([
        { prefix: "web", name: "Web", path: "/code/web", active: true },
        { prefix: "api", name: "API", path: "/code/api", active: false },
      ]),
    ).toEqual(["prefix\tname\tpath\tactive", "web\tWeb\t/code/web\ttrue", "api\tAPI\t/code/api\tfalse"]);
  });
});

describe("runProjectCommand", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const run = async (args: string[], respond: (call: string, body: RequestInit["body"]) => Response, json = true) => {
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) =>
        respond(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`, init?.body),
      { preconnect: globalThis.fetch.preconnect },
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runProjectCommand(args, 5111, {
      json,
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });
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

  const project = { prefix: "myrepo", name: "myrepo", path: "/path/to/myrepo", active: false };

  it("prints the added project with createdConfig and configPath", async () => {
    const configPath = "/path/to/myrepo/.webmux.yaml";
    const { code, stdout } = await run(["add", "/path/to/myrepo"], (call) => {
      expect(call).toBe("POST /api/projects");
      return Response.json({ project, createdConfig: true, configPath });
    });
    expect(code).toBe(0);
    expect(JSON.parse(stdout[0])).toEqual({ ...project, createdConfig: true, configPath });
  });

  it("tells the user a default config with yolo was written", async () => {
    const { code, stdout } = await run(
      ["add", "/path/to/myrepo"],
      () => Response.json({ project, createdConfig: true, configPath: "/path/to/myrepo/.webmux.yaml" }),
      false,
    );
    expect(code).toBe(0);
    expect(stdout).toEqual([
      "Added myrepo (myrepo) — /path/to/myrepo",
      "Created a default .webmux.yaml (agents run with yolo: true).",
      "Every option is documented inline — review it and commit it.",
    ]);
  });

  it("prints only the added line when the repo already had a config", async () => {
    const { code, stdout } = await run(
      ["add", "/path/to/myrepo"],
      () => Response.json({ project, createdConfig: false, configPath: "/path/to/myrepo/.webmux.yaml" }),
      false,
    );
    expect(code).toBe(0);
    expect(stdout).toEqual(["Added myrepo (myrepo) — /path/to/myrepo"]);
  });

  it("writes the CLI default override through the project config API", async () => {
    const response = { defaultAgentId: "codex", localDefaultAgentId: "codex" };
    const { code, stdout } = await run(["default-agent", "web", "codex"], (call, body) => {
      expect(call).toBe("PUT /api/projects/web/config/default-agent");
      expect(body).toBe(JSON.stringify({ agent: "codex" }));
      return Response.json(response);
    });
    expect(code).toBe(0);
    expect(JSON.parse(stdout[0])).toEqual(response);
  });

  it("prints the removed prefix", async () => {
    const { code, stdout } = await run(["rm", "web"], () => Response.json({ ok: true }));
    expect(code).toBe(0);
    expect(JSON.parse(stdout[0])).toEqual({ removed: "web" });
  });

  it("prints a failure as a JSON error on stdout", async () => {
    const { code, stdout, stderr } = await run(["rm", "nope"], () =>
      Response.json({ error: "Project not found" }, { status: 404 }),
    );
    expect(code).toBe(3);
    expect(JSON.parse(stdout[0])).toEqual({ error: { code: "not_found", message: "Project not found" } });
    expect(stderr).toEqual([]);
  });
});
