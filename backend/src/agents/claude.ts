import { mkdir, readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isRecord } from "../lib/type-guards";
import { home, type HookConfigFile, newestFirst, quoteShell, shellFileContents, type StampedSession } from "./shared";
import type { AgentAdapter, BuiltInLaunchInput, RuntimeArtifactsContext } from "./types";

/** The directory name Claude gives a cwd under `~/.claude/projects`. */
export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

function buildClaudeInvocation(input: BuiltInLaunchInput): string {
  const promptSuffix = input.prompt ? ` -- ${quoteShell(input.prompt)}` : "";
  const yoloFlag = input.yolo ? " --dangerously-skip-permissions" : "";
  const systemPromptFlag = input.systemPromptPath
    ? ` --append-system-prompt ${shellFileContents(input.systemPromptPath)}`
    : "";
  if (input.launchMode === "fork" && input.forkFromSessionId) {
    // Fork the parent into a NEW session, pinning the child id when provided so
    // the tab service can track it deterministically.
    const pin = input.pinSessionId ? ` --session-id ${quoteShell(input.pinSessionId)}` : "";
    return `claude${yoloFlag} --resume ${quoteShell(input.forkFromSessionId)} --fork-session${pin}${systemPromptFlag}${promptSuffix}`;
  }
  if (input.launchMode === "resume") {
    // `--resume <id>` restores a specific session (e.g. a fork on reopen); `--continue`
    // resumes the most recent. Either way the prompt is submitted as the first new turn,
    // avoiding the tmux paste/Enter race that hits Claude's TUI before its input loop is ready.
    const resumeTarget = input.resumeConversationId
      ? ` --resume ${quoteShell(input.resumeConversationId)}`
      : " --continue";
    return `claude${yoloFlag}${resumeTarget}${systemPromptFlag}${promptSuffix}`;
  }
  return `claude${yoloFlag}${systemPromptFlag}${promptSuffix}`;
}

async function listClaudeSessionIds(cwd: string): Promise<string[]> {
  const dir = join(home(), ".claude", "projects", encodeClaudeProjectDir(cwd));
  const names = await readdir(dir).catch((): string[] => []);
  const stamped = await Promise.all(
    names
      .filter((name) => name.endsWith(".jsonl"))
      .map(async (name): Promise<StampedSession | null> => {
        const info = await stat(join(dir, name)).catch(() => null);
        return info ? { sessionId: basename(name, ".jsonl"), mtimeMs: info.mtimeMs } : null;
      }),
  );
  return newestFirst(stamped.filter((entry): entry is StampedSession => entry !== null));
}

export function claudeSettingsPath(worktreePath: string): string {
  return join(worktreePath, ".claude", "settings.local.json");
}

function buildClaudeHookSettings(input: { agentCtlPath: string }): HookConfigFile {
  return {
    hooks: {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: `${quoteShell(input.agentCtlPath)} claude-user-prompt-submit`,
              async: true,
            },
          ],
        },
      ],
      Notification: [
        {
          matcher: "permission_prompt|elicitation_dialog",
          hooks: [
            {
              type: "command",
              command: `${quoteShell(input.agentCtlPath)} status-changed --lifecycle idle`,
              async: true,
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: `${quoteShell(input.agentCtlPath)} agent-stopped`,
              async: true,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          hooks: [
            {
              type: "command",
              command: `${quoteShell(input.agentCtlPath)} status-changed --lifecycle running`,
              async: true,
            },
          ],
        },
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: `${quoteShell(input.agentCtlPath)} claude-post-tool-use`,
              async: true,
            },
          ],
        },
      ],
    },
  };
}

async function mergeClaudeSettings(settingsPath: string, hookSettings: HookConfigFile["hooks"]): Promise<void> {
  let existing: Record<string, unknown> = {};

  try {
    const file = Bun.file(settingsPath);
    if (await file.exists()) {
      const parsed = await file.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    }
  } catch {
    existing = {};
  }

  const existingHooks = existing.hooks;
  const mergedHooks =
    existingHooks && typeof existingHooks === "object" && !Array.isArray(existingHooks)
      ? { ...existingHooks, ...hookSettings }
      : hookSettings;
  const merged = { ...existing, hooks: mergedHooks };
  await Bun.write(settingsPath, JSON.stringify(merged, null, 2) + "\n");
}

async function writeClaudeRuntimeArtifacts(ctx: RuntimeArtifactsContext): Promise<void> {
  const settingsPath = claudeSettingsPath(ctx.worktreePath);
  await mkdir(dirname(settingsPath), { recursive: true });
  const hooks = buildClaudeHookSettings(ctx).hooks;
  if (!isRecord(hooks)) {
    throw new Error("Invalid Claude hook settings");
  }
  await mergeClaudeSettings(settingsPath, hooks);
}

export const claudeAdapter: AgentAdapter = {
  id: "claude",
  label: "Claude",
  binary: "claude",
  sandbox: {
    install: "npm i -g @anthropic-ai/claude-code",
    homeMounts: [".claude", ".claude.json"],
    authEnv: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  },
  capabilities: {
    terminal: true,
    inAppChat: true,
    conversationHistory: true,
    interrupt: true,
    resume: true,
  },
  chatProvider: "claude",
  acp: {
    launch: {
      kind: "package",
      adapterPackage: "@agentclientprotocol/claude-agent-acp",
      adapterEntry: "dist/index.js",
      cliPathEnv: "CLAUDE_CODE_EXECUTABLE",
    },
    minCliVersion: "2.1.328",
    yoloMode: "bypassPermissions",
    // Without it recent models stream empty thinking blocks, so chat shows no thinking text.
    env: { CLAUDE_CODE_THINKING_DISPLAY: "summarized" },
    // Tells which background commands and monitors still run (see `runningClaudeTasks`).
    sessionMeta: {
      claudeCode: { emitRawSDKMessages: [{ type: "system", subtype: "background_tasks_changed" }] },
    },
    systemPrompt: "session",
  },
  supportsPinnedSessionId: true,
  buildCommand: buildClaudeInvocation,
  generatedArtifactExcludes: [".claude/settings.local.json"],
  writeRuntimeArtifacts: writeClaudeRuntimeArtifacts,
  listSessionIds: listClaudeSessionIds,
};
