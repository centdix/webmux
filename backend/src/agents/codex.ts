import { mkdir, readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isRecord } from "../lib/type-guards";
import { home, type HookConfigFile, newestFirst, quoteShell, shellFileContents, type StampedSession } from "./shared";
import type { AgentAdapter, BuiltInLaunchInput, RuntimeArtifactsContext } from "./types";

function buildCodexInvocation(input: BuiltInLaunchInput): string {
  const promptSuffix = input.prompt ? ` -- ${quoteShell(input.prompt)}` : "";
  const hooksFlag = " --enable hooks";
  const yoloFlag = input.yolo ? " --yolo" : "";
  if (input.launchMode === "fork" && input.forkFromSessionId) {
    // `codex fork <id>` branches the session into a fresh one with inherited history.
    return `codex${hooksFlag}${yoloFlag} fork ${quoteShell(input.forkFromSessionId)}${promptSuffix}`;
  }
  if (input.launchMode === "resume") {
    // `codex resume --last` takes the prompt after `--`, so a follow-up is
    // processed before the TUI starts — no paste/Enter race.
    const resumeTarget = input.resumeConversationId ? ` ${quoteShell(input.resumeConversationId)}` : " --last";
    return `codex${hooksFlag}${yoloFlag} resume${resumeTarget}${promptSuffix}`;
  }
  if (input.systemPromptPath) {
    return `codex${hooksFlag}${yoloFlag} -c developer_instructions=${shellFileContents(input.systemPromptPath)}${promptSuffix}`;
  }
  return `codex${hooksFlag}${yoloFlag}${promptSuffix}`;
}

async function readCodexSessionCwdId(path: string): Promise<{ id: string; cwd: string } | null> {
  try {
    // The `session_meta` record carrying cwd + id is the first line; 16KB covers it.
    const head = await Bun.file(path).slice(0, 16384).text();
    const firstLine = head.split("\n", 1)[0];
    if (!firstLine) return null;
    const parsed: unknown = JSON.parse(firstLine);
    if (!isRecord(parsed) || parsed.type !== "session_meta" || !isRecord(parsed.payload)) return null;
    const { id, cwd } = parsed.payload;
    return typeof id === "string" && typeof cwd === "string" ? { id, cwd } : null;
  } catch {
    return null;
  }
}

async function listCodexSessionIds(cwd: string): Promise<string[]> {
  const root = join(home(), ".codex", "sessions");
  const relPaths = await readdir(root, { recursive: true }).catch((): string[] => []);
  const rollouts = relPaths.filter((rel) => {
    const name = basename(rel);
    return name.startsWith("rollout-") && name.endsWith(".jsonl");
  });
  const stamped = await Promise.all(
    rollouts.map(async (rel): Promise<StampedSession | null> => {
      const path = join(root, rel);
      const meta = await readCodexSessionCwdId(path);
      if (!meta || meta.cwd !== cwd) return null;
      const info = await stat(path).catch(() => null);
      return info ? { sessionId: meta.id, mtimeMs: info.mtimeMs } : null;
    }),
  );
  return newestFirst(stamped.filter((entry): entry is StampedSession => entry !== null));
}

export function codexHooksPath(worktreePath: string): string {
  return join(worktreePath, ".codex", "hooks.json");
}

function buildCodexHookSettings(input: { agentCtlPath: string }): HookConfigFile {
  const statusCommand = `${quoteShell(input.agentCtlPath)} status-changed --lifecycle running --best-effort`;
  return {
    hooks: {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: `${quoteShell(input.agentCtlPath)} codex-user-prompt-submit`,
              timeout: 30,
            },
          ],
        },
      ],
      PermissionRequest: [
        {
          hooks: [
            {
              type: "command",
              command: `${quoteShell(input.agentCtlPath)} codex-permission-request`,
              timeout: 30,
            },
          ],
        },
      ],
      PreToolUse: [
        {
          hooks: [
            {
              type: "command",
              command: statusCommand,
              timeout: 30,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: "Bash",
          hooks: [
            {
              type: "command",
              command: `${quoteShell(input.agentCtlPath)} codex-post-tool-use`,
              timeout: 30,
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: `${quoteShell(input.agentCtlPath)} codex-stop`,
              timeout: 30,
            },
          ],
        },
      ],
    },
  };
}

function commandStartsWithAgentCtl(command: string, agentCtlPath: string): boolean {
  const trimmedCommand = command.trimStart();
  const quotedAgentCtlPath = quoteShell(agentCtlPath);
  return (
    trimmedCommand === agentCtlPath ||
    trimmedCommand.startsWith(`${agentCtlPath} `) ||
    trimmedCommand === quotedAgentCtlPath ||
    trimmedCommand.startsWith(`${quotedAgentCtlPath} `)
  );
}

function isWebmuxHookGroup(group: unknown, agentCtlPath: string): boolean {
  if (!isRecord(group) || !Array.isArray(group.hooks)) return false;
  return group.hooks.some(
    (hook) =>
      isRecord(hook) && typeof hook.command === "string" && commandStartsWithAgentCtl(hook.command, agentCtlPath),
  );
}

async function mergeCodexHooksFile(
  hooksPath: string,
  hookSettings: HookConfigFile["hooks"],
  agentCtlPath: string,
): Promise<void> {
  let existing: Record<string, unknown> = {};

  try {
    const file = Bun.file(hooksPath);
    if (await file.exists()) {
      const parsed = await file.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    }
  } catch {
    existing = {};
  }

  // Webmux groups are dropped from every event, so one webmux no longer generates goes away too.
  const existingHooks = isRecord(existing.hooks) ? existing.hooks : {};
  const mergedHooks: Record<string, unknown> = {};
  for (const [eventName, eventGroups] of Object.entries(existingHooks)) {
    if (!Array.isArray(eventGroups)) {
      mergedHooks[eventName] = eventGroups;
      continue;
    }
    const preservedGroups = eventGroups.filter((group) => !isWebmuxHookGroup(group, agentCtlPath));
    if (preservedGroups.length > 0) mergedHooks[eventName] = preservedGroups;
  }
  for (const [eventName, groups] of Object.entries(hookSettings)) {
    const preservedGroups = mergedHooks[eventName];
    mergedHooks[eventName] = [...(Array.isArray(preservedGroups) ? preservedGroups : []), ...groups];
  }

  await Bun.write(hooksPath, JSON.stringify({ ...existing, hooks: mergedHooks }, null, 2) + "\n");
}

async function writeCodexRuntimeArtifacts(ctx: RuntimeArtifactsContext): Promise<void> {
  const hooksPath = codexHooksPath(ctx.worktreePath);
  await mkdir(dirname(hooksPath), { recursive: true });
  await mergeCodexHooksFile(hooksPath, buildCodexHookSettings(ctx).hooks, ctx.agentCtlPath);
}

export const codexAdapter: AgentAdapter = {
  id: "codex",
  label: "Codex",
  binary: "codex",
  sandbox: {
    install: "npm i -g @openai/codex",
    homeMounts: [".codex"],
    authEnv: ["OPENAI_API_KEY"],
  },
  capabilities: {
    terminal: true,
    inAppChat: true,
    conversationHistory: true,
    interrupt: true,
    resume: true,
  },
  chatProvider: "codex",
  acp: {
    launch: {
      kind: "package",
      adapterPackage: "@agentclientprotocol/codex-acp",
      adapterEntry: "dist/index.js",
      cliPathEnv: "CODEX_PATH",
    },
    minCliVersion: null,
    yoloMode: "agent-full-access",
    systemPrompt: "session",
  },
  supportsPinnedSessionId: false,
  buildCommand: buildCodexInvocation,
  generatedArtifactExcludes: [".codex/hooks.json"],
  writeRuntimeArtifacts: writeCodexRuntimeArtifacts,
  listSessionIds: listCodexSessionIds,
};
