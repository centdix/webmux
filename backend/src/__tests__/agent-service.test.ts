import { describe, expect, it } from "bun:test";
import type { AgentDefinition } from "../services/agent-registry";
import {
  buildAgentPaneCommand,
  buildDockerAgentPaneCommand,
  buildDockerShellCommand,
  buildManagedShellCommand,
  buildSandboxInstallCommand,
} from "../services/agent-service";

const BUILT_IN_LABELS = { claude: "Claude", codex: "Codex", opencode: "opencode", pi: "pi" } as const;

function builtInAgent(id: "claude" | "codex" | "opencode" | "pi"): AgentDefinition {
  return {
    id,
    label: BUILT_IN_LABELS[id],
    kind: "builtin",
    capabilities: {
      terminal: true,
      inAppChat: id !== "opencode" && id !== "pi",
      conversationHistory: id !== "opencode" && id !== "pi",
      interrupt: id !== "opencode" && id !== "pi",
      resume: true,
    },
    implementation: {
      type: "builtin",
      agent: id,
    },
  };
}

function customAgent(overrides: {
  id?: string;
  label?: string;
  startCommand: string;
  resumeCommand?: string;
  sandboxInstall?: string;
}): AgentDefinition {
  return {
    id: overrides.id ?? "gemini",
    label: overrides.label ?? "Gemini CLI",
    kind: "custom",
    capabilities: {
      terminal: true,
      inAppChat: false,
      conversationHistory: false,
      interrupt: false,
      resume: overrides.resumeCommand !== undefined,
    },
    implementation: {
      type: "custom",
      config: {
        label: overrides.label ?? "Gemini CLI",
        startCommand: overrides.startCommand,
        ...(overrides.resumeCommand ? { resumeCommand: overrides.resumeCommand } : {}),
        ...(overrides.sandboxInstall ? { sandboxInstall: overrides.sandboxInstall } : {}),
      },
    },
  };
}

describe("buildSandboxInstallCommand", () => {
  it("skips the install when the binary is on PATH, else installs under the tools lock with the tools prefix", () => {
    const cmd = buildSandboxInstallCommand("npm i -g @openai/codex", "codex");
    expect(cmd.startsWith("command -v codex >/dev/null 2>&1 || {")).toBe(true);
    expect(cmd).toContain(
      "NPM_CONFIG_PREFIX=/opt/webmux/tools BUN_INSTALL=/opt/webmux/tools/bun flock /opt/webmux/tools/.lock sh -c",
    );
    expect(cmd).toContain("npm i -g @openai/codex");
    // Re-checked under the lock so a concurrent installer is not repeated.
    expect(cmd.match(/command -v codex/g)?.length).toBe(3);
  });

  it("falls back to an unlocked install when flock is missing", () => {
    expect(buildSandboxInstallCommand("x", "y")).toContain(
      "else NPM_CONFIG_PREFIX=/opt/webmux/tools BUN_INSTALL=/opt/webmux/tools/bun sh -c",
    );
  });

  it("without a binary, always runs the install", () => {
    const cmd = buildSandboxInstallCommand("npm i -g @google/gemini-cli");
    expect(cmd.startsWith("if command -v flock")).toBe(true);
    expect(cmd).not.toContain("|| {");
  });

  it("is valid sh, whatever a user-supplied install ends with", () => {
    const installs = ["npm i -g a", "echo 'b'", "npm i -g x;", "npm i -g x # pin", "npm i -g x &", "a\nb"];
    for (const install of installs) {
      for (const cmd of [buildSandboxInstallCommand(install, "a"), buildSandboxInstallCommand(install)]) {
        expect(Bun.spawnSync(["sh", "-n", "-c", cmd]).exitCode).toBe(0);
        // The inner locked script must parse too.
        const inner = Bun.spawnSync([
          "sh",
          "-c",
          `set -- ${cmd.replace(/^.*?flock \/opt\/webmux\/tools\/\.lock sh -c /, "").replace(/; else .*$/, "")}; printf %s "$1"`,
        ]);
        expect(Bun.spawnSync(["sh", "-n", "-c", inner.stdout.toString()]).exitCode).toBe(0);
      }
    }
  });

  it("runs the install with npm/bun pointed at the tools volume", () => {
    expect(buildSandboxInstallCommand("x", "y")).toContain(
      "NPM_CONFIG_PREFIX=/opt/webmux/tools BUN_INSTALL=/opt/webmux/tools/bun flock",
    );
  });
});

describe("agent-service command builders", () => {
  it("builds a managed shell command that sources runtime.env", () => {
    const command = buildManagedShellCommand("/tmp/gitdir/webmux/runtime.env", "/bin/zsh");
    expect(command).toContain("bash -lc");
    expect(command).toContain("/tmp/gitdir/webmux/runtime.env");
    expect(command).toContain("set -a");
    expect(command).toContain("set +a");
    expect(command).toContain("/bin/zsh");
  });

  it("wraps built-in agent commands with runtime.env loading", () => {
    const claude = buildAgentPaneCommand({
      agent: builtInAgent("claude"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      prompt: "fix the tests",
    });

    expect(claude).toContain("/tmp/gitdir/webmux/runtime.env");
    expect(claude).toContain("set -a");
    expect(claude).toContain("set +a");
    expect(claude).toContain("claude");
    expect(claude).toContain("fix the tests");
    expect(claude).not.toContain("--continue");
  });

  it("reads the system prompt from its file on fresh launches instead of inlining it", () => {
    const base = {
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      systemPromptPath: "/tmp/gitdir/webmux/system-prompt.md",
    };

    expect(buildAgentPaneCommand({ ...base, agent: builtInAgent("claude") })).toContain(
      `claude --append-system-prompt "$(cat '/tmp/gitdir/webmux/system-prompt.md')"`,
    );
    expect(buildAgentPaneCommand({ ...base, agent: builtInAgent("codex") })).toContain(
      `codex --enable hooks -c developer_instructions="$(cat '/tmp/gitdir/webmux/system-prompt.md')"`,
    );
  });

  it("uses claude continue on resume and skips system prompt; no prompt = no replay", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("claude"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      yolo: true,
      systemPromptPath: "/tmp/gitdir/webmux/system-prompt.md",
      launchMode: "resume",
    });

    expect(command).toContain("claude --dangerously-skip-permissions --continue");
    expect(command).not.toContain("--append-system-prompt");
    expect(command).not.toContain("system-prompt.md");
    expect(command).not.toContain(" -- ");
  });

  it("appends the follow-up prompt to claude --continue when one is provided", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("claude"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      yolo: true,
      prompt: "fix the tests",
      launchMode: "resume",
    });

    expect(command).toContain("claude --dangerously-skip-permissions --continue -- 'fix the tests'");
  });

  it("resumes a specific claude session by id when one is provided", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("claude"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      yolo: true,
      launchMode: "resume",
      resumeConversationId: "sess-123",
    });

    expect(command).toContain("claude --dangerously-skip-permissions --resume 'sess-123'");
    expect(command).not.toContain("--continue");
  });

  it("forks a claude session and pins the child session id", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("claude"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      yolo: true,
      launchMode: "fork",
      forkFromSessionId: "root-abc",
      pinSessionId: "child-xyz",
    });

    expect(command).toContain(
      "claude --dangerously-skip-permissions --resume 'root-abc' --fork-session --session-id 'child-xyz'",
    );
  });

  it("forks a codex session via the fork subcommand", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("codex"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      launchMode: "fork",
      forkFromSessionId: "root-abc",
    });

    expect(command).toContain("codex --enable hooks fork 'root-abc'");
    expect(command).not.toContain("--session-id");
  });

  it("resumes a specific codex session by id", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("codex"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      launchMode: "resume",
      resumeConversationId: "thread-9",
    });

    expect(command).toContain("codex --enable hooks resume 'thread-9'");
  });

  it("passes the initial prompt to opencode with --prompt so the TUI submits it", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("opencode"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      yolo: true,
      prompt: "fix the tests",
    });

    expect(command).toContain("opencode --auto --prompt 'fix the tests'");
    expect(command).not.toContain(" -- ");
    expect(command).not.toContain("OPENCODE_CONFIG_CONTENT");
  });

  it("hands opencode the system prompt file as an extra instructions file", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("opencode"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      systemPromptPath: "/tmp/gitdir/webmux/system-prompt.md",
    });

    expect(command).toContain(
      'OPENCODE_CONFIG_CONTENT=\'{"instructions":["/tmp/gitdir/webmux/system-prompt.md"]}\' opencode',
    );
    expect(command).not.toContain("printf");
  });

  it("resumes opencode by session id, and falls back to --continue without one", () => {
    const base = {
      agent: builtInAgent("opencode"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      launchMode: "resume" as const,
    };

    expect(buildAgentPaneCommand({ ...base, resumeConversationId: "ses_123" })).toContain(
      "opencode --session 'ses_123'",
    );
    expect(buildAgentPaneCommand(base)).toContain("opencode --continue");
  });

  it("forks an opencode session without pinning a child id", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("opencode"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      launchMode: "fork",
      forkFromSessionId: "ses_root",
    });

    expect(command).toContain("opencode --session 'ses_root' --fork");
    expect(command).not.toContain("--session-id");
  });

  it("starts pi with the webmux extension, a native system prompt and a trailing prompt", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("pi"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      yolo: true,
      systemPromptPath: "/tmp/gitdir/webmux/system-prompt.md",
      prompt: "fix the tests",
    });

    expect(command).toContain(
      `pi -e '/tmp/gitdir/webmux/webmux-pi-extension.js' --append-system-prompt "$(cat '/tmp/gitdir/webmux/system-prompt.md')" 'fix the tests'`,
    );
    expect(command).not.toContain("yolo");
  });

  it("resumes pi by session id, and falls back to --continue without one", () => {
    const base = {
      agent: builtInAgent("pi"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      launchMode: "resume" as const,
    };

    expect(buildAgentPaneCommand({ ...base, resumeConversationId: "abc-123" })).toContain(
      "pi -e '/tmp/gitdir/webmux/webmux-pi-extension.js' --session 'abc-123'",
    );
    expect(buildAgentPaneCommand(base)).toContain("pi -e '/tmp/gitdir/webmux/webmux-pi-extension.js' --continue");
  });

  it("forks a pi session into a pinned child id", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("pi"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      launchMode: "fork",
      forkFromSessionId: "root-id",
      pinSessionId: "child-id",
    });

    expect(command).toContain(
      "pi -e '/tmp/gitdir/webmux/webmux-pi-extension.js' --fork 'root-id' --session-id 'child-id'",
    );
  });

  it("builds docker commands that exec inside the container", () => {
    const shell = buildDockerShellCommand(
      "wm-feature-container",
      "/repos/feature",
      "/repos/main/.git/worktrees/feature/webmux/runtime.env",
      { uid: 1000, gid: 1001 },
      "/bin/zsh",
    );
    const agent = buildDockerAgentPaneCommand({
      agent: builtInAgent("codex"),
      runtimeEnvPath: "/repos/main/.git/worktrees/feature/webmux/runtime.env",
      repoRoot: "/repos/main",
      worktreePath: "/repos/feature",
      branch: "feature",
      profileName: "default",
      yolo: true,
      prompt: "ship the fix",
    });

    expect(shell).toContain(
      "docker exec -it -u 1000:1001 -e HOME='/home/webmux' -w '/repos/feature' 'wm-feature-container' /bin/sh -c",
    );
    expect(shell).toContain("/bin/zsh");
    expect(shell).toContain(
      'export NPM_CONFIG_PREFIX=/opt/webmux/tools BUN_INSTALL=/opt/webmux/tools/bun PATH="/opt/webmux/tools/bin:/opt/webmux/tools/bun/bin:$PATH:/home/webmux/.local/bin:/usr/local/bin:/home/webmux/.bun/bin:/home/webmux/.cargo/bin"',
    );
    expect(agent).toContain("codex --enable hooks --yolo");
    expect(agent).toContain("ship the fix");
    expect(agent).toContain(
      'export NPM_CONFIG_PREFIX=/opt/webmux/tools BUN_INSTALL=/opt/webmux/tools/bun PATH="/opt/webmux/tools/bin:/opt/webmux/tools/bun/bin:$PATH:/home/webmux/.local/bin:/usr/local/bin:/home/webmux/.bun/bin:/home/webmux/.cargo/bin"',
    );
    expect(agent).not.toContain("docker exec");
  });

  it("installs the worktree's built-in agent and bun before launching it in docker", () => {
    const agent = buildDockerAgentPaneCommand({
      agent: builtInAgent("claude"),
      runtimeEnvPath: "/repos/main/.git/worktrees/feature/webmux/runtime.env",
      repoRoot: "/repos/main",
      worktreePath: "/repos/feature",
      branch: "feature",
      profileName: "default",
    });
    const install = buildSandboxInstallCommand("npm i -g @anthropic-ai/claude-code", "claude");
    const bun = buildSandboxInstallCommand("npm i -g bun", "bun");
    expect(agent).toContain(install);
    expect(agent).toContain(`if command -v webmux >/dev/null 2>&1; then ${bun}; fi`);
    // PATH first, then bun, then the agent install, then the agent itself.
    expect(agent.indexOf("export PATH=")).toBeLessThan(agent.indexOf(bun));
    expect(agent.indexOf(bun)).toBeLessThan(agent.indexOf(install));
    expect(agent.indexOf(install)).toBeLessThan(agent.lastIndexOf("claude "));
    expect(agent).not.toContain("@openai/codex");
    expect(agent).toContain(`{ ${install}; } || echo`);
    // Global installs and agent self-updates land in the tools volume at runtime too.
    expect(agent).toContain("export NPM_CONFIG_PREFIX=/opt/webmux/tools BUN_INSTALL=/opt/webmux/tools/bun PATH=");
    expect(Bun.spawnSync(["sh", "-n", "-c", agent]).exitCode).toBe(0);
  });

  it("runs a custom agent's sandboxInstall in docker, and nothing without one", () => {
    const base = {
      runtimeEnvPath: "/r/runtime.env",
      repoRoot: "/repos/main",
      worktreePath: "/repos/feature",
      branch: "feature",
      profileName: "default",
    };
    const withInstall = buildDockerAgentPaneCommand({
      ...base,
      agent: customAgent({ startCommand: "gemini", sandboxInstall: "npm i -g @google/gemini-cli" }),
    });
    expect(withInstall).toContain(buildSandboxInstallCommand("npm i -g @google/gemini-cli"));
    expect(Bun.spawnSync(["sh", "-n", "-c", withInstall]).exitCode).toBe(0);
    const trailing = buildDockerAgentPaneCommand({
      ...base,
      agent: customAgent({ startCommand: "gemini;", sandboxInstall: "npm i -g g;" }),
    });
    expect(Bun.spawnSync(["sh", "-n", "-c", trailing]).exitCode).toBe(0);
    const without = buildDockerAgentPaneCommand({ ...base, agent: customAgent({ startCommand: "gemini" }) });
    expect(without).not.toContain("running the agent's sandbox install");
  });

  it("host agent commands carry no sandbox install", () => {
    const command = buildAgentPaneCommand({
      agent: customAgent({ startCommand: "gemini", sandboxInstall: "npm i -g x" }),
      runtimeEnvPath: "/r/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/wt",
      branch: "feature",
      profileName: "default",
    });
    expect(command).not.toContain("npm i -g");
    expect(command).not.toContain("flock");
  });

  it("defaults docker shell commands to /bin/bash instead of the host shell path", () => {
    const shell = buildDockerShellCommand(
      "wm-feature-container",
      "/repos/feature",
      "/repos/main/.git/worktrees/feature/webmux/runtime.env",
      { uid: 1000, gid: 1001 },
    );

    expect(shell).toContain("/bin/bash");
    expect(shell).not.toContain(" /bin/sh -lc ");
    expect(shell).toContain(
      'export NPM_CONFIG_PREFIX=/opt/webmux/tools BUN_INSTALL=/opt/webmux/tools/bun PATH="/opt/webmux/tools/bin:/opt/webmux/tools/bun/bin:$PATH:/home/webmux/.local/bin:/usr/local/bin:/home/webmux/.bun/bin:/home/webmux/.cargo/bin"',
    );
  });

  it("falls back to /bin/sh when the preferred docker shell is unavailable", () => {
    const shell = buildDockerShellCommand(
      "wm-feature-container",
      "/repos/feature",
      "/repos/main/.git/worktrees/feature/webmux/runtime.env",
      { uid: 1000, gid: 1001 },
      "/missing/bash",
    );

    expect(shell).toContain("/missing/bash");
    expect(shell).toContain("elif [ -x /bin/sh ]; then exec /bin/sh -i;");
  });

  it("uses codex resume --last and skips developer_instructions; no prompt = no replay", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("codex"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      yolo: true,
      systemPromptPath: "/tmp/gitdir/webmux/system-prompt.md",
      launchMode: "resume",
    });

    expect(command).toContain("codex --enable hooks --yolo resume --last");
    expect(command).not.toContain("developer_instructions=");
    expect(command).not.toContain("system-prompt.md");
    expect(command).not.toContain(" -- ");
  });

  it("appends the follow-up prompt to codex resume --last when one is provided", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("codex"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      yolo: true,
      prompt: "ship the fix",
      launchMode: "resume",
    });

    expect(command).toContain("codex --enable hooks --yolo resume --last -- 'ship the fix'");
  });

  it("uses an explicit Codex conversation id when refreshing a terminal", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("codex"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      yolo: true,
      launchMode: "resume",
      resumeConversationId: "thread-refresh",
    });

    expect(command).toContain("codex --enable hooks --yolo resume 'thread-refresh'");
    expect(command).not.toContain("resume --last");
  });

  it("uses -- before the prompt so dash-prefixed prompts are not parsed as flags", () => {
    const claude = buildAgentPaneCommand({
      agent: builtInAgent("claude"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      prompt: "--- fix the bug",
    });
    expect(claude).toContain("-- '--- fix the bug'");

    const codex = buildAgentPaneCommand({
      agent: builtInAgent("codex"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      prompt: "--help",
    });
    expect(codex).toContain("-- '--help'");
    expect(codex).toContain("codex --enable hooks");
  });

  it("omits -- when no prompt is provided", () => {
    const command = buildAgentPaneCommand({
      agent: builtInAgent("claude"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      systemPromptPath: "/tmp/gitdir/webmux/system-prompt.md",
    });
    expect(command).not.toContain(" -- ");
  });

  it("adds the claude permissions bypass flag only when profile yolo is enabled", () => {
    const normal = buildAgentPaneCommand({
      agent: builtInAgent("claude"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
    });
    const yolo = buildAgentPaneCommand({
      agent: builtInAgent("claude"),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature",
      profileName: "default",
      yolo: true,
    });

    expect(normal).not.toContain("--dangerously-skip-permissions");
    expect(yolo).toContain("--dangerously-skip-permissions");
  });

  it("renders custom agent placeholders through exported env vars", () => {
    const command = buildAgentPaneCommand({
      agent: customAgent({
        startCommand: 'gemini --prompt "${PROMPT}" --cwd "${WORKTREE_PATH}" --profile "${PROFILE}"',
      }),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature/search",
      profileName: "sandbox",
      prompt: "fix the tests",
      systemPromptPath: "/tmp/gitdir/webmux/system-prompt.md",
    });

    expect(command).toContain("export WEBMUX_AGENT_PROMPT='fix the tests'");
    expect(command).toContain(`export WEBMUX_AGENT_SYSTEM_PROMPT="$(cat '/tmp/gitdir/webmux/system-prompt.md')"`);
    expect(command).toContain("export WEBMUX_AGENT_WORKTREE_PATH='/repo/__worktrees/feature'");
    expect(command).toContain("export WEBMUX_AGENT_PROFILE='sandbox'");
    expect(command).toContain(
      'gemini --prompt "$WEBMUX_AGENT_PROMPT" --cwd "$WEBMUX_AGENT_WORKTREE_PATH" --profile "$WEBMUX_AGENT_PROFILE"',
    );
  });

  it("uses a custom agent resume command when available", () => {
    const command = buildAgentPaneCommand({
      agent: customAgent({
        startCommand: 'gemini start --prompt "${PROMPT}"',
        resumeCommand: 'gemini resume --branch "${BRANCH}"',
      }),
      runtimeEnvPath: "/tmp/gitdir/webmux/runtime.env",
      repoRoot: "/repo",
      worktreePath: "/repo/__worktrees/feature",
      branch: "feature/search",
      profileName: "default",
      prompt: "fix the tests",
      launchMode: "resume",
    });

    expect(command).toContain('gemini resume --branch "$WEBMUX_AGENT_BRANCH"');
    expect(command).not.toContain('gemini start --prompt "$WEBMUX_AGENT_PROMPT"');
  });
});
