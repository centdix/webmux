import { randomUUID } from "node:crypto";
import { readWorktreeMeta, writeWorktreeMeta } from "../adapters/fs";
import type { GitGateway } from "../adapters/git";
import type { TerminalAttachTarget } from "../adapters/terminal";
import type { AgentsUiInterruptResponse, AgentsUiSendMessageResponse } from "../domain/agents-ui";
import type { ProjectConfig } from "../domain/config";
import type { WorktreeMeta, WorktreeSnapshot } from "../domain/model";
import type { AgentChatSupport, AgentChatSupportResult } from "./agent-chat-service";
import { classifyAgentsTerminalWorktreeError } from "./agents-ui-action-service";
import { agentsWorktreeNotFoundMessage } from "./agents-ui-service";
import { isPendingClaudeConversationId, type ClaudeConversationService } from "./claude-conversation-service";
import type { ClaudeConversationStreamService } from "./claude-conversation-stream-service";
import {
  buildClaudeStreamingLaunchContext,
  type ClaudeStreamingLaunchContext,
} from "./claude-streaming-launch-service";
import type { ProjectRuntime } from "./project-runtime";
import { err, ok, type WorktreeConversationResult } from "./worktree-conversation-result";
import type { WorktreeConversationService } from "./worktree-conversation-service";

type AgentAction = "chat" | "interrupt";
export type TerminalOutcome = { ok: true } | { ok: false; error: string };

/** The agent's tmux pane, used when the agent has no owned chat run. */
export interface AgentTerminal {
  /** Throws when the worktree has no open tmux window (see `classifyAgentsTerminalWorktreeError`). */
  resolveTarget(worktreeId: string): Promise<TerminalAttachTarget>;
  sendPrompt(
    worktreeId: string,
    target: TerminalAttachTarget,
    text: string,
    submitDelayMs: number,
  ): Promise<TerminalOutcome>;
  interrupt(target: TerminalAttachTarget): Promise<TerminalOutcome>;
}

export interface AgentMessageServiceDependencies {
  config: Pick<ProjectConfig, "profiles">;
  git: Pick<GitGateway, "resolveWorktreeGitDir">;
  projectRuntime: Pick<ProjectRuntime, "getWorktree" | "applyEvent" | "setAgentTerminalStale">;
  codexConversations: Pick<
    WorktreeConversationService,
    "sendWorktreeConversationMessage" | "interruptWorktreeConversation"
  >;
  claudeConversations: Pick<ClaudeConversationService, "readWorktreeConversation" | "setWorktreeConversationSession">;
  claudeStream: Pick<ClaudeConversationStreamService, "startRun" | "interrupt">;
  terminal: AgentTerminal;
  findWorktree: (worktreeId: string) => Promise<WorktreeSnapshot | null>;
  resolveChatSupport: (worktree: WorktreeSnapshot, action: AgentAction) => AgentChatSupportResult;
  readMeta?: (gitDir: string) => Promise<WorktreeMeta | null>;
  writeMeta?: (gitDir: string, meta: WorktreeMeta) => Promise<void>;
}

interface ClaudeRunInput {
  worktree: WorktreeSnapshot;
  text: string;
  conversationId: string;
  launchContext: ClaudeStreamingLaunchContext;
}

interface AgentTarget {
  worktree: WorktreeSnapshot;
  chatSupport: AgentChatSupport;
}

const NOT_OPEN_MESSAGES: Record<AgentAction, string> = {
  chat: "Open this worktree in the main dashboard before sending messages here",
  interrupt: "Open this worktree in the main dashboard before interrupting it here",
};

const BUSY_MESSAGE =
  "Claude is already running in the terminal. Wait for it to finish before sending a web chat message.";

function isBusyAgentStatus(status: string): boolean {
  return status === "starting" || status === "running";
}

/** tmux has no real turn id; history replaces this optimistic placeholder on refresh. */
function placeholderTmuxTurnId(): string {
  return `tmux:${randomUUID()}`;
}

/** Delivers dashboard chat messages and interrupts to a worktree's agent: Codex goes
 *  through its app-server; Claude through an owned `claude -p` run when the profile
 *  streams, otherwise through the agent's tmux pane. */
export class AgentMessageService {
  private readonly readMeta: (gitDir: string) => Promise<WorktreeMeta | null>;
  private readonly writeMeta: (gitDir: string, meta: WorktreeMeta) => Promise<void>;
  /** Worktrees with an owned Claude run being started; the agent is not "running" until it has. */
  private readonly startingClaudeRuns = new Set<string>();

  constructor(private readonly deps: AgentMessageServiceDependencies) {
    this.readMeta = deps.readMeta ?? readWorktreeMeta;
    this.writeMeta = deps.writeMeta ?? writeWorktreeMeta;
  }

  async sendMessage(
    worktreeId: string,
    text: string,
  ): Promise<WorktreeConversationResult<AgentsUiSendMessageResponse>> {
    const target = await this.resolveTarget(worktreeId, "chat");
    if (!target.ok) return target;
    const { worktree, chatSupport } = target.data;

    if (chatSupport.provider === "codex") {
      const sent = await this.deps.codexConversations.sendWorktreeConversationMessage(worktree, text);
      if (sent.ok) await this.markAgentTerminalStale(worktree);
      return sent;
    }

    const conversation = await this.deps.claudeConversations.readWorktreeConversation(worktree);
    if (!conversation.ok) return conversation;
    const { conversationId } = conversation.data.conversation;

    const launchContext = await this.resolveClaudeStreamingLaunchContext(worktree);
    if (!launchContext.ok) return launchContext;
    if (launchContext.data) {
      return await this.startClaudeRun({ worktree, text, conversationId, launchContext: launchContext.data });
    }

    const typed = await this.withTerminal(worktreeId, (terminalTarget) =>
      this.deps.terminal.sendPrompt(worktreeId, terminalTarget, text, chatSupport.submitDelayMs),
    );
    if (!typed.ok) return typed;
    return ok({ conversationId, turnId: placeholderTmuxTurnId(), running: true, streaming: false });
  }

  async interrupt(worktreeId: string): Promise<WorktreeConversationResult<AgentsUiInterruptResponse>> {
    const target = await this.resolveTarget(worktreeId, "interrupt");
    if (!target.ok) return target;
    const { worktree, chatSupport } = target.data;

    if (chatSupport.provider === "codex") {
      const interrupted = await this.deps.codexConversations.interruptWorktreeConversation(worktree);
      if (interrupted.ok) await this.markAgentTerminalStale(worktree);
      return interrupted;
    }

    const conversation = await this.deps.claudeConversations.readWorktreeConversation(worktree);
    if (!conversation.ok) return conversation;
    const { conversationId, activeTurnId } = conversation.data.conversation;

    const ownedRun = this.deps.claudeStream.interrupt(conversationId);
    if (ownedRun.ok) {
      await this.markAgentTerminalStale(worktree);
      return ok({ conversationId, turnId: ownedRun.turnId, interrupted: true, streaming: true });
    }

    const interrupted = await this.withTerminal(worktreeId, (terminalTarget) =>
      this.deps.terminal.interrupt(terminalTarget),
    );
    if (!interrupted.ok) return interrupted;
    return ok({
      conversationId,
      turnId: activeTurnId ?? placeholderTmuxTurnId(),
      interrupted: true,
      streaming: false,
    });
  }

  /** The worktree a send or interrupt targets: it must be open in the dashboard and run an agent that supports `action`. */
  private async resolveTarget(
    worktreeId: string,
    action: AgentAction,
  ): Promise<WorktreeConversationResult<AgentTarget>> {
    const worktree = await this.deps.findWorktree(worktreeId);
    if (!worktree) return err(404, agentsWorktreeNotFoundMessage(worktreeId));
    if (!worktree.mux) return err(409, NOT_OPEN_MESSAGES[action]);

    const chatSupport = this.deps.resolveChatSupport(worktree, action);
    if (!chatSupport.ok) return err(chatSupport.status, chatSupport.error);
    return ok({ worktree, chatSupport: chatSupport.data });
  }

  /** Run `act` against the agent pane: 404/409 when the pane cannot be found, 503 when tmux fails. */
  private async withTerminal(
    worktreeId: string,
    act: (target: TerminalAttachTarget) => Promise<TerminalOutcome>,
  ): Promise<WorktreeConversationResult<null>> {
    let target: TerminalAttachTarget;
    try {
      target = await this.deps.terminal.resolveTarget(worktreeId);
    } catch (error) {
      const classified = classifyAgentsTerminalWorktreeError(error);
      if (!classified) throw error;
      return err(classified.status, classified.error);
    }

    const result = await act(target);
    return result.ok ? ok(null) : err(503, result.error);
  }

  private async loadMeta(worktree: WorktreeSnapshot): Promise<{ gitDir: string; meta: WorktreeMeta | null }> {
    const gitDir = await this.deps.git.resolveWorktreeGitDir(worktree.path);
    return { gitDir, meta: await this.readMeta(gitDir) };
  }

  /** The web chat moved the conversation past what the agent's terminal shows. */
  private async markAgentTerminalStale(worktree: WorktreeSnapshot): Promise<void> {
    const { gitDir, meta } = await this.loadMeta(worktree);
    if (!meta) return;

    await this.writeMeta(gitDir, { ...meta, agentTerminalStale: true });
    if (this.deps.projectRuntime.getWorktree(worktree.id)) {
      this.deps.projectRuntime.setAgentTerminalStale(worktree.id, true);
    }
  }

  /** Drive the worktree agent lifecycle from the backend-owned `claude -p` web
   *  chat run. The hook-based lifecycle (UserPromptSubmit/Stop) is best-effort and
   *  can be lost or reordered, leaving the worktree stuck "running" so the busy
   *  gate blocks the next web message even though nothing is running. The owned
   *  run's start/settle is authoritative, so we set it directly. */
  private setAgentLifecycle(worktree: WorktreeSnapshot, lifecycle: "running" | "stopped"): void {
    if (!this.deps.projectRuntime.getWorktree(worktree.id)) return;
    this.deps.projectRuntime.applyEvent({ type: "agent_status_changed", worktreeId: worktree.id, lifecycle });
  }

  /** The owned-run launch context, or null when the profile does not stream (Docker), so messages go to tmux. */
  private async resolveClaudeStreamingLaunchContext(
    worktree: WorktreeSnapshot,
  ): Promise<WorktreeConversationResult<ClaudeStreamingLaunchContext | null>> {
    const { meta } = await this.loadMeta(worktree);
    if (!meta) return err(409, "Worktree metadata is missing");

    const profile = this.deps.config.profiles[meta.profile];
    if (!profile) return err(409, `Profile is missing for Claude web chat: ${meta.profile}`);

    return ok(await buildClaudeStreamingLaunchContext({ meta, profile, worktreePath: worktree.path }));
  }

  private async startClaudeRun(
    input: ClaudeRunInput,
  ): Promise<WorktreeConversationResult<AgentsUiSendMessageResponse>> {
    const { worktree } = input;
    // The snapshot status may predate a concurrent send, so re-read the live lifecycle.
    const status = this.deps.projectRuntime.getWorktree(worktree.id)?.agent.lifecycle ?? worktree.status;
    if (isBusyAgentStatus(status) || this.startingClaudeRuns.has(worktree.id)) return err(409, BUSY_MESSAGE);

    this.startingClaudeRuns.add(worktree.id);
    try {
      return await this.launchClaudeRun(input);
    } finally {
      this.startingClaudeRuns.delete(worktree.id);
    }
  }

  private async launchClaudeRun(
    input: ClaudeRunInput,
  ): Promise<WorktreeConversationResult<AgentsUiSendMessageResponse>> {
    const { worktree, launchContext } = input;
    const isNewSession = isPendingClaudeConversationId(input.conversationId);
    const sessionId = isNewSession ? randomUUID() : input.conversationId;
    if (isNewSession) {
      const saved = await this.deps.claudeConversations.setWorktreeConversationSession(worktree, sessionId);
      if (!saved.ok) return saved;
    }

    // TODO: a tool-call-ending turn can still re-stick "running" if the subprocess's async PostToolUse hook lands after this onRunSettled; fully fix by suppressing status hooks for owned runs.
    const turnId = `claude-turn:${randomUUID()}`;
    const started = this.deps.claudeStream.startRun({
      conversationId: sessionId,
      turnId,
      cwd: worktree.path,
      prompt: input.text,
      env: launchContext.env,
      permissionMode: launchContext.permissionMode,
      systemPrompt: launchContext.systemPrompt,
      ...(isNewSession ? { sessionId } : { resumeSessionId: sessionId }),
      onRunSettled: () => this.setAgentLifecycle(worktree, "stopped"),
    });
    if (!started.ok) return err(409, started.error);

    this.setAgentLifecycle(worktree, "running");
    // Re-reads the meta: setWorktreeConversationSession may have just rewritten it.
    await this.markAgentTerminalStale(worktree);
    return ok({ conversationId: sessionId, turnId, running: true, streaming: true });
  }
}
