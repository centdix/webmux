import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { opencodeSessionsPath } from "../agents/opencode";
import { ensureAgentRuntimeArtifacts } from "../adapters/agent-runtime";
import { ensureWorktreeStorageDirs } from "../adapters/fs";

async function writeControlEnv(agentCtlPath: string, controlUrl: string): Promise<void> {
  await Bun.write(
    join(agentCtlPath, "..", "control.env"),
    [
      `WEBMUX_CONTROL_URL='${controlUrl}'`,
      "WEBMUX_CONTROL_TOKEN='test-token'",
      "WEBMUX_WORKTREE_ID='worktree-1'",
      "WEBMUX_BRANCH='feature/test'",
      "",
    ].join("\n"),
  );
}

/** Replace agentctl with a script that logs its arguments, one call per line. */
async function stubAgentCtl(agentCtlPath: string): Promise<string> {
  const logPath = `${agentCtlPath}.calls`;
  await Bun.write(agentCtlPath, `#!/bin/sh\necho "$*" >> '${logPath}'\n`);
  await chmod(agentCtlPath, 0o755);
  return logPath;
}

describe("ensureAgentRuntimeArtifacts", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("writes agent control helpers and agent hook settings into worktree-owned paths", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-gitdir-"));
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-worktree-"));
    tempDirs.push(gitDir, worktreePath);

    await ensureWorktreeStorageDirs(gitDir);
    const artifacts = await ensureAgentRuntimeArtifacts({
      gitDir,
      worktreePath,
    });

    expect(await Bun.file(artifacts.agentCtlPath).text()).toContain("webmux-agentctl");
    expect(await Bun.file(artifacts.agentCtlPath).text()).toContain("claude-user-prompt-submit");
    expect(await Bun.file(artifacts.agentCtlPath).text()).toContain("codex-user-prompt-submit");
    expect(await Bun.file(artifacts.agentCtlPath).text()).toContain("agent_status_changed");

    const settings = (await Bun.file(artifacts.claudeSettingsPath).json()) as {
      hooks?: {
        UserPromptSubmit?: Array<{ hooks?: Array<{ command?: string }> }>;
        Notification?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>;
        Stop?: Array<{ hooks?: Array<{ command?: string }> }>;
        PostToolUse?: Array<{ hooks?: Array<{ command?: string }> }>;
      };
    };

    expect(settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command).toContain("webmux-agentctl");
    expect(settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command).toContain("claude-user-prompt-submit");
    expect(settings.hooks?.Notification?.[0]?.matcher).toBe("permission_prompt|elicitation_dialog");
    expect(settings.hooks?.Notification?.[0]?.hooks?.[0]?.command).toContain("status-changed --lifecycle idle");
    expect(settings.hooks?.Stop?.[0]?.hooks?.[0]?.command).toContain("agent-stopped");
    expect(settings.hooks?.PostToolUse?.[0]?.hooks?.[0]?.command).toContain("status-changed --lifecycle running");
    expect(settings.hooks?.PostToolUse?.[1]?.hooks?.[0]?.command).toContain("claude-post-tool-use");

    const codexHooks = (await Bun.file(artifacts.codexHooksPath).json()) as {
      hooks?: {
        SessionStart?: Array<{ matcher?: string; hooks?: Array<{ command?: string; timeout?: number }> }>;
        UserPromptSubmit?: Array<{ hooks?: Array<{ command?: string; timeout?: number }> }>;
        PermissionRequest?: Array<{ hooks?: Array<{ command?: string; timeout?: number }> }>;
        PreToolUse?: Array<{ hooks?: Array<{ command?: string; timeout?: number }> }>;
        Stop?: Array<{ hooks?: Array<{ command?: string; timeout?: number }> }>;
        PostToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string; timeout?: number }> }>;
      };
    };

    expect(codexHooks.hooks?.SessionStart?.[0]?.matcher).toBe("startup|resume|clear");
    expect(codexHooks.hooks?.SessionStart?.[0]?.hooks?.[0]?.command).toContain("codex-session-start");
    expect(codexHooks.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command).toContain("codex-user-prompt-submit");
    expect(codexHooks.hooks?.PermissionRequest?.[0]?.hooks?.[0]?.command).toContain("codex-permission-request");
    expect(codexHooks.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command).toContain("status-changed --lifecycle running");
    expect(codexHooks.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command).toContain("--best-effort");
    expect(codexHooks.hooks?.Stop?.[0]?.hooks?.[0]?.command).toContain("codex-stop");
    expect(codexHooks.hooks?.PostToolUse).toHaveLength(1);
    expect(codexHooks.hooks?.PostToolUse?.[0]?.matcher).toBe("Bash");
    expect(codexHooks.hooks?.PostToolUse?.[0]?.hooks?.[0]?.command).toContain("codex-post-tool-use");
    expect(codexHooks.hooks?.PostToolUse?.[0]?.hooks?.[0]?.timeout).toBe(30);
    const exclude = await Bun.file(join(gitDir, "info", "exclude")).text();
    expect(exclude).toContain(".codex/hooks.json");
    expect(exclude).toContain(".opencode/plugin/webmux.js");
    expect(exclude).toContain(".opencode/webmux-instructions.md");
    expect(exclude).toContain(".opencode/webmux-sessions.jsonl");
  });

  it("generates a loadable opencode plugin wired to agentctl and the session log", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-gitdir-"));
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-worktree-"));
    tempDirs.push(gitDir, worktreePath);

    await ensureWorktreeStorageDirs(gitDir);
    const artifacts = await ensureAgentRuntimeArtifacts({ gitDir, worktreePath });

    expect(artifacts.opencodePluginPath).toBe(join(worktreePath, ".opencode", "plugin", "webmux.js"));
    const plugin = await Bun.file(artifacts.opencodePluginPath).text();
    expect(plugin).toContain(artifacts.agentCtlPath);
    expect(plugin).toContain(opencodeSessionsPath(worktreePath));
    expect(plugin).toContain("session.idle");
    expect(plugin).toContain("agent-stopped");
    expect(plugin).toContain("opencode-post-tool-use");

    // opencode imports the plugin file directly, so it has to be valid loadable ESM.
    const loaded = (await import(artifacts.opencodePluginPath)) as { WebmuxBridge?: unknown };
    expect(typeof loaded.WebmuxBridge).toBe("function");
  });

  it("writes a loadable pi extension into the webmux storage dir", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-gitdir-"));
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-worktree-"));
    tempDirs.push(gitDir, worktreePath);

    await ensureWorktreeStorageDirs(gitDir);
    const artifacts = await ensureAgentRuntimeArtifacts({ gitDir, worktreePath });

    expect(artifacts.piExtensionPath).toBe(join(gitDir, "webmux", "webmux-pi-extension.js"));
    const extension = await Bun.file(artifacts.piExtensionPath).text();
    expect(extension).toContain(artifacts.agentCtlPath);
    expect(extension).toContain("agent_settled");
    expect(extension).toContain("agent-stopped");
    expect(extension).toContain("pi-post-tool-use");

    const loaded = (await import(artifacts.piExtensionPath)) as { default?: unknown };
    expect(typeof loaded.default).toBe("function");
  });

  it("reports pi's session start as closed, not as waiting for input", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-gitdir-"));
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-worktree-"));
    tempDirs.push(gitDir, worktreePath);

    await ensureWorktreeStorageDirs(gitDir);
    const artifacts = await ensureAgentRuntimeArtifacts({ gitDir, worktreePath });
    const logPath = await stubAgentCtl(artifacts.agentCtlPath);

    const handlers = new Map<string, () => Promise<void>>();
    const loaded = (await import(artifacts.piExtensionPath)) as {
      default: (pi: { on: (event: string, handler: () => Promise<void>) => void }) => void;
    };
    loaded.default({ on: (event, handler) => handlers.set(event, handler) });
    await handlers.get("session_start")?.();

    expect(await Bun.file(logPath).text()).toBe("status-changed --lifecycle closed --best-effort\n");
  });

  it("reports opencode's start as closed, not as waiting for input", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-gitdir-"));
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-worktree-"));
    tempDirs.push(gitDir, worktreePath);

    await ensureWorktreeStorageDirs(gitDir);
    const artifacts = await ensureAgentRuntimeArtifacts({ gitDir, worktreePath });
    const logPath = await stubAgentCtl(artifacts.agentCtlPath);

    const loaded = (await import(artifacts.opencodePluginPath)) as { WebmuxBridge: () => Promise<unknown> };
    await loaded.WebmuxBridge();

    expect(await Bun.file(logPath).text()).toBe("status-changed --lifecycle closed --best-effort\n");
  });

  it("reports Codex's session start as closed, not as waiting for input", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-gitdir-"));
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-worktree-"));
    tempDirs.push(gitDir, worktreePath);
    let capturedPayload: unknown;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        capturedPayload = await request.json();
        return Response.json({ ok: true });
      },
    });

    try {
      await ensureWorktreeStorageDirs(gitDir);
      const artifacts = await ensureAgentRuntimeArtifacts({ gitDir, worktreePath });
      await writeControlEnv(artifacts.agentCtlPath, `http://127.0.0.1:${server.port}/runtime-events`);

      const process = Bun.spawn([artifacts.agentCtlPath, "codex-session-start"], { stdout: "pipe", stderr: "pipe" });

      expect(await process.exited).toBe(0);
      expect(capturedPayload).toEqual({ type: "agent_status_changed", worktreeId: "worktree-1", lifecycle: "closed" });
    } finally {
      server.stop(true);
    }
  });

  it("detects PR creation from pi's pi-post-tool-use payloads", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-gitdir-"));
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-worktree-"));
    tempDirs.push(gitDir, worktreePath);
    let capturedPayload: unknown;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        capturedPayload = await request.json();
        return Response.json({ ok: true });
      },
    });

    try {
      await ensureWorktreeStorageDirs(gitDir);
      const artifacts = await ensureAgentRuntimeArtifacts({ gitDir, worktreePath });
      await writeControlEnv(artifacts.agentCtlPath, `http://127.0.0.1:${server.port}/runtime-events`);

      const process = Bun.spawn([artifacts.agentCtlPath, "pi-post-tool-use"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      process.stdin.write(
        JSON.stringify({
          tool_name: "bash",
          tool_input: { command: "gh pr create --fill" },
          tool_response: {
            content: [{ type: "text", text: "https://github.com/windmill-labs/webmux/pull/322" }],
          },
        }),
      );
      process.stdin.end();

      expect(await process.exited).toBe(0);
      expect(capturedPayload).toEqual({
        type: "pr_opened",
        worktreeId: "worktree-1",
        url: "https://github.com/windmill-labs/webmux/pull/322",
      });
    } finally {
      server.stop(true);
    }
  });

  it("detects PR creation from opencode's lowercase bash tool payloads", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-gitdir-"));
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-worktree-"));
    tempDirs.push(gitDir, worktreePath);
    let capturedPayload: unknown;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        capturedPayload = await request.json();
        return Response.json({ ok: true });
      },
    });

    try {
      await ensureWorktreeStorageDirs(gitDir);
      const artifacts = await ensureAgentRuntimeArtifacts({ gitDir, worktreePath });
      await writeControlEnv(artifacts.agentCtlPath, `http://127.0.0.1:${server.port}/runtime-events`);

      const process = Bun.spawn([artifacts.agentCtlPath, "opencode-post-tool-use"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      process.stdin.write(
        JSON.stringify({
          tool_name: "bash",
          tool_input: { command: "gh pr create --fill" },
          tool_response: {
            output: "Created pull request: https://github.com/windmill-labs/webmux/pull/321",
          },
        }),
      );
      process.stdin.end();

      const [exitCode] = await Promise.all([
        process.exited,
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
      ]);

      expect(exitCode).toBe(0);
      expect(capturedPayload).toEqual({
        type: "pr_opened",
        worktreeId: "worktree-1",
        url: "https://github.com/windmill-labs/webmux/pull/321",
      });
    } finally {
      server.stop(true);
    }
  });

  it("preserves non-webmux Codex hooks when refreshing generated hooks", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-gitdir-"));
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-worktree-"));
    tempDirs.push(gitDir, worktreePath);

    await ensureWorktreeStorageDirs(gitDir);
    const staleGeneratedCommand = `${join(gitDir, "webmux", "webmux-agentctl")} codex-user-prompt-submit`;
    await mkdir(join(worktreePath, ".codex"), { recursive: true });
    await Bun.write(
      join(worktreePath, ".codex", "hooks.json"),
      JSON.stringify(
        {
          hooks: {
            UserPromptSubmit: [
              {
                hooks: [
                  {
                    type: "command",
                    command: "echo keep-me",
                  },
                ],
              },
              {
                hooks: [
                  {
                    type: "command",
                    command: "sh -lc 'echo webmux-agentctl wrapper'",
                  },
                ],
              },
              {
                hooks: [
                  {
                    type: "command",
                    command: staleGeneratedCommand,
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ) + "\n",
    );

    const artifacts = await ensureAgentRuntimeArtifacts({
      gitDir,
      worktreePath,
    });
    await ensureAgentRuntimeArtifacts({
      gitDir,
      worktreePath,
    });

    const codexHooks = (await Bun.file(artifacts.codexHooksPath).json()) as {
      hooks?: {
        UserPromptSubmit?: Array<{ hooks?: Array<{ command?: string }> }>;
      };
    };
    const commands =
      codexHooks.hooks?.UserPromptSubmit?.flatMap((group) => group.hooks?.map((hook) => hook.command ?? "") ?? []) ??
      [];

    expect(commands.filter((command) => command.includes("keep-me"))).toHaveLength(1);
    expect(commands.filter((command) => command.includes("webmux-agentctl wrapper"))).toHaveLength(1);
    expect(commands.filter((command) => command.includes("codex-user-prompt-submit"))).toHaveLength(1);
    expect(commands.some((command) => command === staleGeneratedCommand)).toBe(false);
  });

  it("lets Codex stop continue naturally when the control endpoint is unreachable", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-gitdir-"));
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-worktree-"));
    tempDirs.push(gitDir, worktreePath);

    await ensureWorktreeStorageDirs(gitDir);
    const artifacts = await ensureAgentRuntimeArtifacts({
      gitDir,
      worktreePath,
    });
    await writeControlEnv(artifacts.agentCtlPath, "http://127.0.0.1:1/runtime-events");

    const process = Bun.spawn([artifacts.agentCtlPath, "codex-stop"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual({});
  });

  it("detects Codex Bash PR creation payloads", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-gitdir-"));
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-agent-runtime-worktree-"));
    tempDirs.push(gitDir, worktreePath);
    let capturedPayload: unknown;

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        capturedPayload = await request.json();
        return Response.json({ ok: true });
      },
    });

    try {
      await ensureWorktreeStorageDirs(gitDir);
      const artifacts = await ensureAgentRuntimeArtifacts({
        gitDir,
        worktreePath,
      });
      await writeControlEnv(artifacts.agentCtlPath, `http://127.0.0.1:${server.port}/runtime-events`);

      const process = Bun.spawn([artifacts.agentCtlPath, "codex-post-tool-use"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      process.stdin.write(
        JSON.stringify({
          tool_name: "Bash",
          tool_input: {
            command: "gh pr create --fill",
          },
          tool_response: {
            stdout: "Created pull request: https://github.com/windmill-labs/webmux/pull/123",
          },
        }),
      );
      process.stdin.end();

      const [exitCode] = await Promise.all([
        process.exited,
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
      ]);

      expect(exitCode).toBe(0);
      expect(capturedPayload).toEqual({
        type: "pr_opened",
        worktreeId: "worktree-1",
        url: "https://github.com/windmill-labs/webmux/pull/123",
      });
    } finally {
      server.stop(true);
    }
  });
});
