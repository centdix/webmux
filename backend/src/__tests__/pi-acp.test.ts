import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAcpLaunchEnv } from "../adapters/acp-process";
import { AGENT_ADAPTERS } from "../agents";
import type { AgentAcpSpec } from "../agents/types";

function piSpec(): AgentAcpSpec {
  const spec = AGENT_ADAPTERS.pi.acp;
  if (!spec?.launchEnv) throw new Error("pi has no ACP launchEnv");
  return spec;
}

describe("pi ACP spec", () => {
  it("runs pi-acp from node_modules, pointed at pi through PI_ACP_PI_COMMAND", () => {
    expect(piSpec()).toMatchObject({
      launch: {
        kind: "package",
        adapterPackage: "pi-acp",
        adapterEntry: "dist/index.js",
        cliPathEnv: "PI_ACP_PI_COMMAND",
      },
      minCliVersion: "0.99.0",
      yoloMode: null,
      systemPrompt: "launchEnv",
    });
  });
});

describe("pi ACP launchEnv", () => {
  let dir = "";
  let webmuxDir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "webmux-pi-acp-"));
    webmuxDir = join(dir, "web mux");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A stand-in pi that prints each argument on its own line. */
  async function fakePi(): Promise<string> {
    const path = join(dir, "fake pi");
    await writeFile(path, `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done\n`);
    await chmod(path, 0o755);
    return path;
  }

  async function run(command: string, args: string[]): Promise<string[]> {
    const proc = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "inherit" });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    return output.trimEnd().split("\n");
  }

  it("points pi-acp at a wrapper that runs pi with the TUI's extension and system prompt", async () => {
    const cliPath = await fakePi();
    const promptPath = join(dir, "it's the prompt.md");
    await writeFile(promptPath, "Follow the 'webmux' rules.\nTwo lines.");

    const env = await piSpec().launchEnv?.({ systemPromptPath: promptPath, yolo: false, cliPath, webmuxDir });

    const wrapperPath = join(webmuxDir, "pi-acp-command.sh");
    expect(env).toEqual({ PI_ACP_PI_COMMAND: wrapperPath, PI_SKIP_VERSION_CHECK: "1" });
    expect(await Bun.file(wrapperPath).text()).toBe(
      `#!/bin/sh\nexec '${cliPath}' -e '${webmuxDir}/webmux-pi-extension.js' --append-system-prompt "$(cat '${dir}/it'\\''s the prompt.md')" "$@"\n`,
    );
    expect((await stat(wrapperPath)).mode & 0o111).toBe(0o111);
    expect(await run(wrapperPath, ["--mode", "rpc", "--no-themes"])).toEqual([
      "-e",
      join(webmuxDir, "webmux-pi-extension.js"),
      "--append-system-prompt",
      "Follow the 'webmux' rules.",
      "Two lines.",
      "--mode",
      "rpc",
      "--no-themes",
    ]);
  });

  it("only loads the extension when there is no system prompt, and ignores yolo (pi has no permissions)", async () => {
    const cliPath = await fakePi();
    const launchEnv = piSpec().launchEnv;
    const wrapperPath = join(webmuxDir, "pi-acp-command.sh");

    await launchEnv?.({ systemPromptPath: null, yolo: false, cliPath, webmuxDir });
    const safe = await Bun.file(wrapperPath).text();
    await launchEnv?.({ systemPromptPath: null, yolo: true, cliPath, webmuxDir });

    expect(await Bun.file(wrapperPath).text()).toBe(safe);
    expect(await run(wrapperPath, ["--session", "/s.jsonl"])).toEqual([
      "-e",
      join(webmuxDir, "webmux-pi-extension.js"),
      "--session",
      "/s.jsonl",
    ]);
  });

  it("wins over the plain CLI path in the adapter's env", async () => {
    const gitDir = join(dir, "git");
    const env = await buildAcpLaunchEnv(
      {
        worktreeId: "wt",
        agentBinary: "pi",
        spec: piSpec(),
        cwd: "/repo/wt",
        gitDir,
        env: { WEBMUX_WORKTREE_ID: "wt" },
        systemPrompt: "webmux rules",
        yolo: true,
      },
      "/usr/bin/pi",
    );
    const wrapperPath = join(gitDir, "webmux", "pi-acp-command.sh");
    expect(env).toEqual({ WEBMUX_WORKTREE_ID: "wt", PI_ACP_PI_COMMAND: wrapperPath, PI_SKIP_VERSION_CHECK: "1" });
    expect(await Bun.file(wrapperPath).text()).toContain(
      `--append-system-prompt "$(cat '${join(gitDir, "webmux", "acp-system-prompt.md")}')"`,
    );
  });
});
