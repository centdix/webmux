import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { AgentChatAgent } from "@webmux/api-contract";
import {
  ensureWorktreeStorageDirs,
  getWorktreeStoragePaths,
  readWorktreeMeta,
  writeWorktreeMeta,
} from "../adapters/fs";
import { getAgentAdapter } from "../agents";
import type { ProfileConfig, RuntimeKind } from "../domain/config";
import {
  type AcpConfigChoice,
  chosenModel,
  conversationSessionId,
  type WorktreeConversationMeta,
} from "../domain/model";
import { writeFileAtomic } from "../lib/file-atomic";
import { isRecord } from "../lib/type-guards";
import type { AcpConfigChoiceStore, AcpTurnMarker, AcpTurnMarkerStore, AcpWorktreeTarget } from "./acp-session-service";
import type { AgentDefinition } from "./agent-registry";
import { buildHostAgentLaunchContext } from "./host-agent-launch-service";
import { err, ok, type WorktreeConversationResult } from "./worktree-conversation-result";

/** The agent as the chat names it: a built-in agent with an ACP adapter, whatever the runtime; null otherwise. */
export function acpAgentOf(agent: AgentDefinition | null): AgentChatAgent | null {
  if (agent?.kind !== "builtin") return null;
  const kind = agent.implementation.agent;
  return getAgentAdapter(kind).acp === null ? null : kind;
}

/**
 * Whether an agent's chat can run over ACP: a built-in agent with an ACP adapter, on a host
 * runtime. The worktree's `agentMode` says whether it does.
 */
export function resolveAcpChatAgent(input: {
  agent: AgentDefinition | null;
  runtime: RuntimeKind | null;
}): AgentChatAgent | null {
  return input.runtime === "host" ? acpAgentOf(input.agent) : null;
}

const CONVERSATION_PROVIDERS = {
  claude: "claudeCode",
  codex: "codexAppServer",
  opencode: "opencode",
  pi: "pi",
} as const satisfies Record<AgentChatAgent, WorktreeConversationMeta["provider"]>;

export function conversationProvider(agent: AgentChatAgent): WorktreeConversationMeta["provider"] {
  return CONVERSATION_PROVIDERS[agent];
}

/** The worktree's conversation as `agent`'s session `sessionId`, which the TUI resumes and the chat loads. */
export function buildAgentConversationMeta(
  agent: AgentChatAgent,
  sessionId: string,
  cwd: string,
  now: Date,
): WorktreeConversationMeta {
  const base = { conversationId: sessionId, cwd, lastSeenAt: now.toISOString() };
  const provider = CONVERSATION_PROVIDERS[agent];
  return provider === "codexAppServer" ? { ...base, provider, threadId: sessionId } : { ...base, provider, sessionId };
}

export async function resolveAcpWorktreeTarget(input: {
  worktreeId: string;
  agent: AgentChatAgent;
  worktreePath: string;
  gitDir: string;
  profiles: Record<string, ProfileConfig>;
}): Promise<WorktreeConversationResult<AcpWorktreeTarget>> {
  const meta = await readWorktreeMeta(input.gitDir);
  if (!meta) return err(409, "Worktree metadata is missing");
  // The meta on disk, not the runtime state a reconcile may not have caught up with: a switch to terminal
  // stores its mode before it stops the chat, so a chat starting meanwhile is refused here.
  if (meta.agentMode !== "chat") return err(409, "This worktree is not in chat mode");
  const profile = input.profiles[meta.profile];
  if (!profile) return err(409, `Profile is missing: ${meta.profile}`);
  const launch = await buildHostAgentLaunchContext({
    agentId: input.agent,
    meta,
    profile,
    worktreePath: input.worktreePath,
  });
  if (!launch) return err(409, "Chat over ACP is only available for host-runtime worktrees");

  const adapter = getAgentAdapter(input.agent);
  if (!adapter.acp) return err(409, `${adapter.label} has no ACP adapter`);
  // The same session id as the TUI: the one saved for the worktree, which a switch to chat records. Not
  // the newest on disk: sessions are kept by path, so a new worktree at an old path would load another's.
  const sessionId =
    meta.conversation?.provider === conversationProvider(input.agent) ? conversationSessionId(meta.conversation) : null;

  return ok({
    worktreeId: input.worktreeId,
    agent: input.agent,
    agentBinary: adapter.binary,
    spec: adapter.acp,
    cwd: input.worktreePath,
    gitDir: input.gitDir,
    env: launch.env,
    systemPrompt: launch.systemPrompt,
    yolo: launch.yolo,
    sessionId,
  });
}

/** Record the session as the worktree's conversation, so a switch to the TUI resumes it. */
export async function saveAcpSessionId(target: AcpWorktreeTarget, sessionId: string, now: Date): Promise<void> {
  const meta = await readWorktreeMeta(target.gitDir);
  if (!meta) return;
  const conversation = buildAgentConversationMeta(target.agent, sessionId, target.cwd, now);
  await writeWorktreeMeta(target.gitDir, { ...meta, conversation });
}

function parseTurnMarker(raw: unknown): AcpTurnMarker | null {
  if (!isRecord(raw)) return null;
  const { sessionId, turnId, startedAt } = raw;
  return typeof sessionId === "string" && typeof turnId === "string" && typeof startedAt === "string"
    ? { sessionId, turnId, startedAt }
    : null;
}

/** Turn markers in the worktree's webmux storage (`<gitDir>/webmux/acp-turn.json`), so they survive a restart. */
export const fileTurnMarkers: AcpTurnMarkerStore = {
  async read(gitDir) {
    const file = Bun.file(getWorktreeStoragePaths(gitDir).acpTurnPath);
    return (await file.exists()) ? parseTurnMarker(await file.json().catch(() => null)) : null;
  },
  async write(gitDir, marker) {
    const { acpTurnPath } = await ensureWorktreeStorageDirs(gitDir);
    await Bun.write(acpTurnPath, JSON.stringify(marker) + "\n");
  },
  async clear(gitDir) {
    await rm(getWorktreeStoragePaths(gitDir).acpTurnPath, { force: true });
  },
};

function parseConfigChoices(raw: unknown): AcpConfigChoice[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown): AcpConfigChoice[] => {
    if (!isRecord(entry)) return [];
    const { configId, value } = entry;
    return typeof configId === "string" && (typeof value === "string" || typeof value === "boolean")
      ? [{ configId, value }]
      : [];
  });
}

async function readConfigChoicesFile(path: string): Promise<AcpConfigChoice[]> {
  const file = Bun.file(path);
  return (await file.exists()) ? parseConfigChoices(await file.json().catch(() => null)) : [];
}

/** Chat settings in the worktree's webmux storage (`<gitDir>/webmux/acp-config.json`): they survive a restart
 *  and a switch to the terminal, and go with the worktree's git dir when it is removed. */
export const fileConfigChoices: AcpConfigChoiceStore = {
  read: (gitDir) => readConfigChoicesFile(getWorktreeStoragePaths(gitDir).acpConfigPath),
  async write(gitDir, choices) {
    const { acpConfigPath } = await ensureWorktreeStorageDirs(gitDir);
    await Bun.write(acpConfigPath, JSON.stringify(choices) + "\n");
  },
};

/** The worktree's chosen model, which its terminal launches run on too. */
export async function readChosenModel(gitDir: string): Promise<string | undefined> {
  return chosenModel(await fileConfigChoices.read(gitDir));
}

/** The chat settings last chosen for each agent, shared by every project (`<dir>/last-config-<agent>.json`). */
export function createAgentConfigChoices(dir: string): AcpConfigChoiceStore<AgentChatAgent> {
  const pathOf = (agent: AgentChatAgent): string => join(dir, `last-config-${agent}.json`);
  return {
    read: (agent) => readConfigChoicesFile(pathOf(agent)),
    write: (agent, choices) => writeFileAtomic(pathOf(agent), JSON.stringify(choices) + "\n"),
  };
}
