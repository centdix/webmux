import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { buildAcpLaunchEnv, resolveAcpCommand } from "../adapters/acp-process";
import { AGENT_ADAPTERS } from "../agents";
import type { AgentAcpSpec } from "../agents/types";

function piSpec(): AgentAcpSpec {
  const spec = AGENT_ADAPTERS.pi.acp;
  if (!spec) throw new Error("pi has no ACP spec");
  return spec;
}

describe("pi ACP spec", () => {
  it("runs our adapter from the workspace, pointed at pi through WEBMUX_PI_CLI", () => {
    expect(piSpec()).toMatchObject({
      launch: {
        kind: "package",
        adapterPackage: "@webmux/pi-acp",
        adapterEntry: "src/main.ts",
        cliPathEnv: "WEBMUX_PI_CLI",
      },
      minCliVersion: "1.10.0",
      yoloMode: null,
      systemPrompt: "session",
    });
    const command = resolveAcpCommand(piSpec(), "/usr/bin/pi");
    const entry = join(import.meta.dir, "..", "..", "..", "packages", "pi-acp", "src", "main.ts");
    expect(command).toEqual({ ok: true, data: { argv: [process.execPath, entry], marker: entry } });
  });

  it("loads the TUI's webmux extension, and leaves the system prompt to session/new", async () => {
    const gitDir = "/repo/.git/worktrees/wt";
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
        configChoices: [],
      },
      "/usr/bin/pi",
    );
    expect(env).toEqual({
      WEBMUX_WORKTREE_ID: "wt",
      WEBMUX_PI_CLI: "/usr/bin/pi",
      WEBMUX_PI_EXTENSIONS: join(gitDir, "webmux", "webmux-pi-extension.js"),
    });
  });
});
