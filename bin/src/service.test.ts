import { describe, expect, it } from "bun:test";
import { CommandUsageError } from "./commands";
import {
  generateServiceFile,
  parseEnvCliArgs,
  parseServiceArgs,
  parseInstalledServiceConfig,
  readEnvVarsFromUnit,
  readPortFromUnit,
  restartCommands,
  resolveConfirmDecision,
  resolveEnvVars,
  shouldPersistProject,
  type ServiceConfig,
} from "./service.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "webmux-service-env-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("resolveConfirmDecision", () => {
  it("proceeds outright with --yes, regardless of TTY", () => {
    expect(resolveConfirmDecision(true, true)).toBe("proceed");
    expect(resolveConfirmDecision(true, false)).toBe("proceed");
  });

  it("prompts in an interactive shell without --yes", () => {
    expect(resolveConfirmDecision(false, true)).toBe("prompt");
  });

  it("bails in a non-interactive shell without --yes", () => {
    expect(resolveConfirmDecision(false, false)).toBe("abort-noninteractive");
  });
});

describe("restartCommands", () => {
  const base: ServiceConfig = {
    platform: "linux",
    serviceName: "webmux",
    webmuxPath: "/usr/bin/webmux",
    port: 5111,
    envVars: {},
  };

  it("restarts the user unit on linux", () => {
    expect(restartCommands(base)).toEqual([["systemctl", ["--user", "restart", "webmux"]]]);
  });

  it("kickstarts the labeled agent on darwin", () => {
    const [[bin, args]] = restartCommands({ ...base, platform: "darwin" });
    expect(bin).toBe("launchctl");
    expect(args.slice(0, 2)).toEqual(["kickstart", "-k"]);
    expect(args[2]).toMatch(/^gui\/\d+\/com\.webmux\.webmux$/);
  });
});

describe("shouldPersistProject", () => {
  it("persists a webmux repo that isn't registered yet", () => {
    expect(shouldPersistProject("/some/repo", true, ["/other/repo"])).toBe(true);
  });

  it("does not persist when there's no path", () => {
    expect(shouldPersistProject(null, true, [])).toBe(false);
  });

  it("does not persist a repo without a webmux config", () => {
    expect(shouldPersistProject("/some/repo", false, [])).toBe(false);
  });

  it("does not persist a repo that is already registered", () => {
    expect(shouldPersistProject("/some/repo", true, ["/some/repo"])).toBe(false);
  });
});

describe("parseEnvCliArgs", () => {
  it("collects multiple KEY=VAL pairs", () => {
    const { envVars, errors } = parseEnvCliArgs(["LINEAR_API_KEY=lin_xyz", "GITHUB_TOKEN=ghp_abc"]);
    expect(errors).toEqual([]);
    expect(envVars).toEqual({ LINEAR_API_KEY: "lin_xyz", GITHUB_TOKEN: "ghp_abc" });
  });

  it("preserves '=' characters inside the value", () => {
    const { envVars, errors } = parseEnvCliArgs(["JWT=a.b=c"]);
    expect(errors).toEqual([]);
    expect(envVars).toEqual({ JWT: "a.b=c" });
  });

  it("rejects malformed pairs without dropping subsequent ones", () => {
    const { envVars, errors } = parseEnvCliArgs(["no_equals_here", "GOOD=ok"]);
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("KEY=VALUE");
    expect(envVars).toEqual({ GOOD: "ok" });
  });

  it("rejects keys that aren't valid identifiers", () => {
    const { envVars, errors } = parseEnvCliArgs(["1BAD=x"]);
    expect(errors.length).toBe(1);
    expect(envVars).toEqual({});
  });

  it("refuses reserved generator keys", () => {
    const { errors } = parseEnvCliArgs(["PATH=/tmp"]);
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("PATH");
  });
});

describe("parseServiceArgs", () => {
  it("returns null for --help", () => {
    expect(parseServiceArgs(["--help"])).toBeNull();
    expect(parseServiceArgs(["install", "-h"])).toBeNull();
  });

  it("parses the action and its flags", () => {
    expect(
      parseServiceArgs(["install", "--server", "5112", "-y", "--no-auto-env", "--env", "A=1", "--env=B=x=y"]),
    ).toEqual({
      action: "install",
      port: 5112,
      autoPickup: false,
      autoConfirm: true,
      force: false,
      cliEnv: { A: "1", B: "x=y" },
    });
    expect(parseServiceArgs(["status"])).toEqual({
      action: "status",
      port: null,
      autoPickup: true,
      autoConfirm: false,
      force: false,
      cliEnv: {},
    });
    expect(parseServiceArgs(["restart", "--force"])?.force).toBe(true);
  });

  it("rejects a missing or unknown action, extra arguments and unknown options", () => {
    expect(() => parseServiceArgs([])).toThrow(
      new CommandUsageError("Missing subcommand: install|uninstall|restart|status|logs"),
    );
    expect(() => parseServiceArgs(["start"])).toThrow(new CommandUsageError("Unknown service subcommand: start"));
    expect(() => parseServiceArgs(["status", "now"])).toThrow(new CommandUsageError("Unexpected argument: now"));
    expect(() => parseServiceArgs(["install", "--bogus"])).toThrow(new CommandUsageError("Unknown option: --bogus"));
  });

  it("keeps the --server and --env validation messages", () => {
    expect(() => parseServiceArgs(["install", "--server", "abc"])).toThrow(
      new CommandUsageError("--server requires a numeric value"),
    );
    expect(() => parseServiceArgs(["install", "--env"])).toThrow(new CommandUsageError("--env requires a value"));
    expect(() => parseServiceArgs(["install", "--env", "PATH=/tmp", "--env", "nope"])).toThrow(
      new CommandUsageError(
        "--env cannot set PATH — it is managed by the service unit; --env expects KEY=VALUE (got: nope)",
      ),
    );
  });
});

describe("resolveEnvVars", () => {
  it("merges existing + auto-pick + CLI with CLI winning", () => {
    const { envVars } = resolveEnvVars({
      cliEnv: { LINEAR_API_KEY: "cli_value" },
      processEnv: { LINEAR_API_KEY: "shell_value" },
      existing: { LINEAR_API_KEY: "old_value", OTHER: "kept" },
      autoPickup: true,
    });
    // CLI overrides everything; OTHER is preserved from existing unit.
    expect(envVars).toEqual({ LINEAR_API_KEY: "cli_value", OTHER: "kept" });
  });

  it("auto-picks LINEAR_API_KEY from process.env when set", () => {
    const { envVars, notes } = resolveEnvVars({
      cliEnv: {},
      processEnv: { LINEAR_API_KEY: "lin_shell" },
      existing: {},
      autoPickup: true,
    });
    expect(envVars).toEqual({ LINEAR_API_KEY: "lin_shell" });
    expect(notes.some((n) => n.includes("auto-picked"))).toBe(true);
  });

  it("skips auto-pickup when disabled", () => {
    const { envVars } = resolveEnvVars({
      cliEnv: {},
      processEnv: { LINEAR_API_KEY: "lin_shell" },
      existing: {},
      autoPickup: false,
    });
    expect(envVars).toEqual({});
  });

  it("preserves existing env vars when reinstalling without overrides", () => {
    const { envVars } = resolveEnvVars({
      cliEnv: {},
      processEnv: {},
      existing: { LINEAR_API_KEY: "kept" },
      autoPickup: false,
    });
    expect(envVars).toEqual({ LINEAR_API_KEY: "kept" });
  });

  it("treats empty-string env values as unset", () => {
    const { envVars } = resolveEnvVars({
      cliEnv: {},
      processEnv: { LINEAR_API_KEY: "" },
      existing: {},
      autoPickup: true,
    });
    expect(envVars).toEqual({});
  });
});

describe("generateServiceFile + readEnvVarsFromUnit (round-trip)", () => {
  it("round-trips env vars through a systemd unit", async () => {
    await withTempDir(async (dir) => {
      const filePath = join(dir, "webmux-roundtrip.service");
      const config: ServiceConfig = {
        platform: "linux",
        serviceName: "webmux-roundtrip",
        webmuxPath: "/usr/local/bin/webmux",
        port: 5111,
        envVars: { LINEAR_API_KEY: "lin_xyz", FOO: "bar=baz" },
      };
      await writeFile(filePath, generateServiceFile(config));
      const back = readEnvVarsFromUnit(filePath, "linux");
      expect(back).toEqual({ LINEAR_API_KEY: "lin_xyz", FOO: "bar=baz" });
    });
  });

  it("strips a legacy PORT env line from an old unit", async () => {
    await withTempDir(async (dir) => {
      const filePath = join(dir, "webmux.service");
      await writeFile(
        filePath,
        "[Service]\nExecStart=/bin/webmux serve --port 5117\nEnvironment=PORT=5117\nEnvironment=FOO=bar\n",
      );
      expect(readEnvVarsFromUnit(filePath, "linux")).toEqual({ FOO: "bar" });
      expect(readPortFromUnit(filePath)).toBe(5117);
    });
  });

  it("keeps the tmux server alive across restarts with KillMode=process", () => {
    const systemd = generateServiceFile({
      platform: "linux",
      webmuxPath: "/usr/local/bin/webmux",
      serviceName: "webmux",
      port: 5119,
      envVars: {},
    });
    expect(systemd).toContain("\nKillMode=process\n");
  });

  it("passes the port to serve with --server and no PORT env", () => {
    const base = { webmuxPath: "/usr/local/bin/webmux", serviceName: "webmux", port: 5119, envVars: {} };
    const systemd = generateServiceFile({ ...base, platform: "linux" });
    expect(systemd).toContain("ExecStart=/usr/local/bin/webmux serve --server 5119");
    expect(systemd).not.toContain("PORT=");
    const plist = generateServiceFile({ ...base, platform: "darwin" });
    expect(plist).toContain("<string>--server</string>\n    <string>5119</string>");
    expect(plist).not.toContain("<key>PORT</key>");
  });

  it("strips reserved generator keys from the parsed result", async () => {
    await withTempDir(async (dir) => {
      const filePath = join(dir, "webmux-roundtrip.service");
      const config: ServiceConfig = {
        platform: "linux",
        serviceName: "webmux-roundtrip",
        webmuxPath: "/usr/local/bin/webmux",
        port: 5111,
        envVars: { LINEAR_API_KEY: "x" },
      };
      await writeFile(filePath, generateServiceFile(config));
      const back = readEnvVarsFromUnit(filePath, "linux");
      // PORT / WEBMUX_PROJECT_DIR / PATH stay out of the user-env view.
      expect(back).toEqual({ LINEAR_API_KEY: "x" });
    });
  });

  it("round-trips env vars through a launchd plist (XML-escaped)", async () => {
    await withTempDir(async (dir) => {
      const filePath = join(dir, "com.webmux.webmux-roundtrip.plist");
      const config: ServiceConfig = {
        platform: "darwin",
        serviceName: "webmux-roundtrip",
        webmuxPath: "/usr/local/bin/webmux",
        port: 5222,
        envVars: { TOKEN: "needs <escaping> & a&mp", PLAIN: "ok" },
      };
      await writeFile(filePath, generateServiceFile(config));
      const back = readEnvVarsFromUnit(filePath, "darwin");
      expect(back).toEqual({ TOKEN: "needs <escaping> & a&mp", PLAIN: "ok" });
    });
  });

  it("parseInstalledServiceConfig surfaces envVars on the returned config", async () => {
    await withTempDir(async (dir) => {
      const filePath = join(dir, "webmux-roundtrip.service");
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: "roundtrip" }));
      const original: ServiceConfig = {
        platform: "linux",
        serviceName: "webmux-roundtrip",
        webmuxPath: "/usr/local/bin/webmux",
        port: 5117,
        envVars: { LINEAR_API_KEY: "lin_xyz" },
      };
      await writeFile(filePath, generateServiceFile(original));
      const parsed = parseInstalledServiceConfig(filePath, "linux", "/usr/local/bin/webmux");
      expect(parsed).not.toBeNull();
      expect(parsed?.envVars).toEqual({ LINEAR_API_KEY: "lin_xyz" });
      // Idempotent regeneration: generate(parse(generate(x))) === generate(x)
      expect(generateServiceFile(parsed!)).toBe(generateServiceFile(original));
    });
  });
});

describe("readPortFromUnit", () => {
  it("parses --server out of a systemd unit and a launchd plist", async () => {
    await withTempDir(async (dir) => {
      const systemd = join(dir, "webmux.service");
      await writeFile(systemd, "ExecStart=/usr/local/bin/webmux serve --server 5118\nEnvironment=PATH=/bin\n");
      expect(readPortFromUnit(systemd)).toBe(5118);

      const plist = join(dir, "com.webmux.webmux.plist");
      await writeFile(plist, "<array><string>serve</string>\n<string>--server</string>\n<string>5223</string></array>");
      expect(readPortFromUnit(plist)).toBe(5223);
    });
  });

  it("parses the legacy --port out of a systemd unit", async () => {
    await withTempDir(async (dir) => {
      const filePath = join(dir, "webmux.service");
      await writeFile(
        filePath,
        [
          "[Service]",
          "Type=simple",
          "ExecStart=/usr/local/bin/webmux serve --port 5117",
          "WorkingDirectory=/home/x/proj",
        ].join("\n"),
      );

      expect(readPortFromUnit(filePath)).toBe(5117);
    });
  });

  it("parses the legacy --port out of a launchd plist", async () => {
    await withTempDir(async (dir) => {
      const filePath = join(dir, "com.webmux.webmux.plist");
      await writeFile(
        filePath,
        [
          '<plist version="1.0"><dict>',
          "  <key>ProgramArguments</key>",
          "  <array>",
          "    <string>/usr/local/bin/webmux</string>",
          "    <string>serve</string>",
          "    <string>--port</string>",
          "    <string>5222</string>",
          "  </array>",
          "</dict></plist>",
        ].join("\n"),
      );

      expect(readPortFromUnit(filePath)).toBe(5222);
    });
  });

  it("returns null for a unit file without a port", async () => {
    await withTempDir(async (dir) => {
      const filePath = join(dir, "other.service");
      await writeFile(filePath, "ExecStart=/usr/bin/something else\n");

      expect(readPortFromUnit(filePath)).toBeNull();
    });
  });

  it("returns null for a missing file", () => {
    expect(readPortFromUnit("/no/such/path.service")).toBeNull();
  });

  // Round-trips against the exact strings service.ts emits, so a future
  // re-indent or wrapping change in the unit generators surfaces as a failing
  // test rather than a silent regression.
  it("round-trips against the unit format generateServiceFile writes", async () => {
    await withTempDir(async (dir) => {
      const config: ServiceConfig = {
        platform: "linux",
        serviceName: "webmux",
        webmuxPath: "/usr/local/bin/webmux",
        port: 5117,
        envVars: {},
      };
      const filePath = join(dir, "webmux.service");
      await writeFile(filePath, generateServiceFile(config));

      expect(readPortFromUnit(filePath)).toBe(5117);
    });
  });

  it("round-trips against the launchd plist generateServiceFile writes", async () => {
    await withTempDir(async (dir) => {
      const config: ServiceConfig = {
        platform: "darwin",
        serviceName: "webmux",
        webmuxPath: "/usr/local/bin/webmux",
        port: 5222,
        envVars: {},
      };
      const filePath = join(dir, "com.webmux.webmux.plist");
      await writeFile(filePath, generateServiceFile(config));

      expect(readPortFromUnit(filePath)).toBe(5222);
    });
  });
});
