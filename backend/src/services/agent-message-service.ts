import { randomUUID } from "node:crypto";
import { readWorktreeMeta, writeWorktreeMeta } from "../adapters/fs";
import type { GitGateway } from "../adapters/git";
import type { TerminalAttachTarget } from "../adapters/terminal";
import type { AgentsUiInterruptResponse, AgentsUiSendMessageResponse } from "../domain/agents-ui";
import type { ProjectConfig } from "../domain/config";
import type { WorktreeMeta, WorktreeSnapshot } from "../domain/model";
import type { AgentChatSupport, AgentChatSupportResult } from "./agent-chat-service";
import { classifyAgentsTerminalWorktreeError } from "./agents-ui-action-service";
import { isPendingClaudeConversationId, type ClaudeConversationService } from "./claude-conversation-service";
import type { ClaudeConversationStreamService } from "./claude-conversation-stream-service";
import {
  buildClaudeStreamingLaunchContext,
  type ClaudeStreamingLaunchContext,
} from "./claude-streaming-launch-service";
import type { ProjectRuntime } from "./project-runtime";
import { err, ok, type WorktreeConversationResult } from "./worktree-conversation-result";
import type { WorktreeConversationService } from "./worktree-conversation-service";

type TerminalResult = Promise<{ ok: true } | { ok: false; error: string }>;

/** The tmux side of the agent pane, used when the agent has no owned chat run. */
export interface AgentTerminal {
  sendPrompt(
    worktreeId: string,
    target: TerminalAttachTarget,
    text: string,
    paneIndex?: number,
    preamble?: string,
    submitDelayMs?: number,
  ): TerminalResult;
  interruptPrompt(target: TerminalAttachTarget, paneIndex?: number): TerminalResult;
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
  resolveChatSupport: (worktree: WorktreeSnapshot, action: "chat" | "interrupt") => AgentChatSupportResult;
  /** Throws when the worktree has no open tmux window (see `classifyAgentsTerminalWorktreeError`). */
  resolveTerminalWorktree: (worktreeId: string) => Promise<{ worktreeId: string; attachTarget: TerminalAttachTarget }>;
  readMeta?: (gitDir: string) => Promise<WorktreeMeta | null>;
  writeMeta?: (gitDir: string, meta: WorktreeMeta) => Promise<void>;
}

export function agentsWorktreeNotFoundMessage(worktreeId: string): string {
  return `Worktree not found: ${worktreeId}`;
}

function isBusyAgentStatus(status: string): boolean {
  return status === "starting" || status === "running";
}

/** Delivers dashboard chat messages and interrupts to a worktree's agent: through
 *  the Codex app-server, an owned `claude -p` run, or the agent's tmux pane. */
export class AgentMessageService {
  constructor(private readonly deps: AgentMessageServiceDependencies) {}

  async sendMessage(
    worktreeId: string,
    text: string,
  ): Promise<WorktreeConversationResult<AgentsUiSendMessageResponse>> {
    const target = await this.resolveOpenAgentsWorktree(
      worktreeId,
      "chat",
      "Open this worktree in the main dashboard before sending messages here",
    );
    if (!target.ok) return target;
    const { worktree, chatSupport } = target.data;

    if (chatSupport.provider === "codex") {
      const sendResult = await this.deps.codexConversations.sendWorktreeConversationMessage(worktree, text);
      if (!sendResult.ok) return sendResult;
      await this.markAgentTerminalStale(worktree);
      return ok(sendResult.data);
    }

    const conversationResult = await this.deps.claudeConversations.readWorktreeConversation(worktree);
    if (!conversationResult.ok) return conversationResult;
    const { conversationId } = conversationResult.data.conversation;

    const streamingResult = await this.sendClaudeStreamingMessage({ worktree, text, conversationId });
    if (streamingResult) return streamingResult;

    const terminalWorktree = await this.resolveAgentsTerminalWorktree(worktreeId);
    if (!terminalWorktree.ok) return terminalWorktree;
    const sendResult = await this.deps.terminal.sendPrompt(
      terminalWorktree.data.worktreeId,
      terminalWorktree.data.attachTarget,
      text,
      0,
      undefined,
      chatSupport.submitDelayMs,
    );
    if (!sendResult.ok) return err(503, sendResult.error);

    // tmux send has no real turn id yet; history replaces this optimistic placeholder on refresh.
    return ok({
      conversationId,
      turnId: `tmux:${randomUUID()}`,
      running: true,
      streaming: false,
    });
  }

  async interrupt(worktreeId: string): Promise<WorktreeConversationResult<AgentsUiInterruptResponse>> {
    const target = await this.resolveOpenAgentsWorktree(
      worktreeId,
      "interrupt",
      "Open this worktree in the main dashboard before interrupting it here",
    );
    if (!target.ok) return target;
    const { worktree, chatSupport } = target.data;

    if (chatSupport.provider === "codex") {
      const interruptResult = await this.deps.codexConversations.interruptWorktreeConversation(worktree);
      if (!interruptResult.ok) return interruptResult;
      await this.markAgentTerminalStale(worktree);
      return ok(interruptResult.data);
    }

    const conversationResult = await this.deps.claudeConversations.readWorktreeConversation(worktree);
    if (!conversationResult.ok) return conversationResult;
    const { conversationId, activeTurnId } = conversationResult.data.conversation;
    const activeClaudeInterrupt = this.deps.claudeStream.interrupt(conversationId);
    if (activeClaudeInterrupt.ok) {
      await this.markAgentTerminalStale(worktree);
      return ok({
        conversationId,
        turnId: activeClaudeInterrupt.turnId,
        interrupted: true,
        streaming: true,
      });
    }

    const terminalWorktree = await this.resolveAgentsTerminalWorktree(worktreeId);
    if (!terminalWorktree.ok) return terminalWorktree;
    const interruptResult = await this.deps.terminal.interruptPrompt(terminalWorktree.data.attachTarget, 0);
    if (!interruptResult.ok) return err(503, interruptResult.error);

    return ok({
      conversationId,
      turnId: activeTurnId ?? `tmux:${randomUUID()}`,
      interrupted: true,
      streaming: false,
    });
  }

  private async resolveAgentsTerminalWorktree(
    worktreeId: string,
  ): Promise<WorktreeConversationResult<{ worktreeId: string; attachTarget: TerminalAttachTarget }>> {
    try {
      return ok(await this.deps.resolveTerminalWorktree(worktreeId));
    } catch (error) {
      const classified = classifyAgentsTerminalWorktreeError(error);
      if (!classified) throw error;
      return err(classified.status, classified.error);
    }
  }

  /** The worktree a send or interrupt targets: it must be open in the dashboard and run an agent that supports `action`. */
  private async resolveOpenAgentsWorktree(
    worktreeId: string,
    action: "chat" | "interrupt",
    notOpenMessage: string,
  ): Promise<WorktreeConversationResult<{ worktree: WorktreeSnapshot; chatSupport: AgentChatSupport }>> {
    const worktree = await this.deps.findWorktree(worktreeId);
    if (!worktree) return err(404, agentsWorktreeNotFoundMessage(worktreeId));
    if (!worktree.mux) return err(409, notOpenMessage);

    const chatSupport = this.deps.resolveChatSupport(worktree, action);
    if (!chatSupport.ok) return err(chatSupport.status, chatSupport.error);
    return ok({ worktree, chatSupport: chatSupport.data });
  }

  private async readMeta(worktree: WorktreeSnapshot): Promise<{ gitDir: string; meta: WorktreeMeta | null }> {
    const gitDir = await this.deps.git.resolveWorktreeGitDir(worktree.path);
    return { gitDir, meta: await (this.deps.readMeta ?? readWorktreeMeta)(gitDir) };
  }

  private async markAgentTerminalStale(worktree: WorktreeSnapshot): Promise<void> {
    const { gitDir, meta } = await this.readMeta(worktree);
    if (!meta) return;

    await (this.deps.writeMeta ?? writeWorktreeMeta)(gitDir, {
      ...meta,
      agentTerminalStale: true,
    });
    if (this.deps.projectRuntime.getWorktree(meta.worktreeId)) {
      this.deps.projectRuntime.setAgentTerminalStale(meta.worktreeId, true);
    }
  }

  /** Drive the worktree agent lifecycle from the backend-owned `claude -p` web
   *  chat run. The hook-based lifecycle (UserPromptSubmit/Stop) is best-effort and
   *  can be lost or reordered, leaving the worktree stuck "running" so the busy
   *  gate blocks the next web message even though nothing is running. The owned
   *  run's start/settle is authoritative, so we set it directly. */
  private setWorktreeAgentLifecycle(worktree: WorktreeSnapshot, lifecycle: "running" | "stopped"): void {
    if (!this.deps.projectRuntime.getWorktree(worktree.id)) return;
    this.deps.projectRuntime.applyEvent({
      type: "agent_status_changed",
      worktreeId: worktree.id,
      lifecycle,
    });
  }

  private async resolveClaudeStreamingLaunchContext(
    worktree: WorktreeSnapshot,
  ): Promise<WorktreeConversationResult<ClaudeStreamingLaunchContext | null>> {
    const { meta } = await this.readMeta(worktree);
    if (!meta) return err(409, "Worktree metadata is missing");

    const profile = this.deps.config.profiles[meta.profile];
    if (!profile) return err(409, `Profile is missing for Claude web chat: ${meta.profile}`);

    return ok(await buildClaudeStreamingLaunchContext({ meta, profile, worktreePath: worktree.path }));
  }

  /** Send through an owned `claude -p` run; null when the profile does not stream, so the caller falls back to tmux. */
  private async sendClaudeStreamingMessage(input: {
    worktree: WorktreeSnapshot;
    text: string;
    conversationId: string;
  }): Promise<WorktreeConversationResult<AgentsUiSendMessageResponse> | null> {
    const launchContext = await this.resolveClaudeStreamingLaunchContext(input.worktree);
    if (!launchContext.ok) return launchContext;
    if (!launchContext.data) return null;

    if (isBusyAgentStatus(input.worktree.status)) {
      return err(
        409,
        "Claude is already running in the terminal. Wait for it to finish before sending a web chat message.",
      );
    }

    const hasExistingSession = !isPendingClaudeConversationId(input.conversationId);
    const sessionId = hasExistingSession ? input.conversationId : randomUUID();
    if (!hasExistingSession) {
      const saved = await this.deps.claudeConversations.setWorktreeConversationSession(input.worktree, sessionId);
      if (!saved.ok) return saved;
    }

    // TODO: a tool-call-ending turn can still re-stick "running" if the subprocess's async PostToolUse hook lands after this onRunSettled; fully fix by suppressing status hooks for owned runs.
    const turnId = `claude-turn:${randomUUID()}`;
    const started = this.deps.claudeStream.startRun({
      conversationId: sessionId,
      turnId,
      cwd: input.worktree.path,
      prompt: input.text,
      env: launchContext.data.env,
      permissionMode: launchContext.data.permissionMode,
      ...(hasExistingSession ? { resumeSessionId: sessionId } : { sessionId }),
      ...(!hasExistingSession && launchContext.data.systemPrompt
        ? { systemPrompt: launchContext.data.systemPrompt }
        : {}),
      onRunSettled: () => this.setWorktreeAgentLifecycle(input.worktree, "stopped"),
    });
    if (!started.ok) return err(409, started.error);

    this.setWorktreeAgentLifecycle(input.worktree, "running");
    await this.markAgentTerminalStale(input.worktree);
    return ok({
      conversationId: sessionId,
      turnId,
      running: true,
      streaming: true,
    });
  }
}
