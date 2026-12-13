import { describe, expect, it } from "bun:test";
import type { ClaudeCliGateway, ClaudeCliRunCallbacks, ClaudeCliRunHandle } from "../adapters/claude-cli";
import type { TerminalAttachTarget } from "../adapters/terminal";
import type {
  AgentsUiInterruptResponse,
  AgentsUiSendMessageResponse,
  AgentsUiWorktreeConversationResponse,
} from "../domain/agents-ui";
import type { AgentId, ProfileConfig, RuntimeKind } from "../domain/config";
import type { ClaudeWorktreeConversationMeta, WorktreeMeta, WorktreeSnapshot } from "../domain/model";
import { resolveAgentChatSupport } from "../services/agent-chat-service";
import { AgentMessageService, type AgentTerminal } from "../services/agent-message-service";
import { getAgentDefinition } from "../services/agent-registry";
import { buildAgentsUiWorktreeSummary } from "../services/agents-ui-service";
import { buildClaudeConversationMeta } from "../services/claude-conversation-service";
import { ClaudeConversationStreamService } from "../services/claude-conversation-stream-service";
import { ProjectRuntime } from "../services/project-runtime";
import { err, ok, type WorktreeConversationResult } from "../services/worktree-conversation-result";

const WORKTREE_ID = "wt_feature";
const WORKTREE_PATH = "/tmp/agent-message-service/feature";
const GIT_DIR = `${WORKTREE_PATH}/.git`;
const BUSY_MESSAGE =
  "Claude is already running in the terminal. Wait for it to finish before sending a web chat message.";

class FakeClaudeCliGateway implements Pick<ClaudeCliGateway, "sendMessage"> {
  callbacks: ClaudeCliRunCallbacks | null = null;
  params: Parameters<ClaudeCliGateway["sendMessage"]>[0] | null = null;
  readonly prompts: string[] = [];
  interrupted = false;
  spawnError: string | null = null;

  sendMessage(
    params: Parameters<ClaudeCliGateway["sendMessage"]>[0],
    callbacks: ClaudeCliRunCallbacks,
  ): ClaudeCliRunHandle {
    if (this.spawnError) throw new Error(this.spawnError);
    this.params = params;
    this.prompts.push(params.prompt);
    this.callbacks = callbacks;
    return {
      completion: new Promise<void>(() => {}),
      interrupt: () => {
        this.interrupted = true;
      },
      sessionId: Promise.resolve(params.sessionId ?? params.resumeSessionId ?? "session"),
    };
  }

  settle(): void {
    this.callbacks?.onComplete?.("session");
  }

  fail(message: string): void {
    this.callbacks?.onError?.(message);
  }
}

/** Holds the worktree's Claude session the way `ClaudeConversationService` persists it in the meta. */
class FakeClaudeConversations {
  saveFailure: { status: number; error: string } | null = null;

  constructor(
    public conversationId: string,
    public activeTurnId: string | null = null,
  ) {}

  async readWorktreeConversation(
    worktree: WorktreeSnapshot,
  ): Promise<WorktreeConversationResult<AgentsUiWorktreeConversationResponse>> {
    return ok({
      worktree: buildAgentsUiWorktreeSummary(worktree, null),
      conversation: {
        provider: "claudeCode",
        conversationId: this.conversationId,
        cwd: worktree.path,
        running: false,
        activeTurnId: this.activeTurnId,
        messages: [],
      },
    });
  }

  async setWorktreeConversationSession(
    worktree: WorktreeSnapshot,
    sessionId: string,
  ): Promise<WorktreeConversationResult<ClaudeWorktreeConversationMeta>> {
    if (this.saveFailure) return err(this.saveFailure.status, this.saveFailure.error);
    this.conversationId = sessionId;
    return ok(buildClaudeConversationMeta(sessionId, worktree.path, new Date("2026-12-01T00:00:00.000Z")));
  }
}

class FakeCodexConversations {
  readonly sent: string[] = [];
  failure: { status: number; error: string } | null = null;

  async sendWorktreeConversationMessage(
    _worktree: WorktreeSnapshot,
    text: string,
  ): Promise<WorktreeConversationResult<AgentsUiSendMessageResponse>> {
    if (this.failure) return err(this.failure.status, this.failure.error);
    this.sent.push(text);
    return ok({ conversationId: "thread-1", turnId: "codex-turn-1", running: true, streaming: true });
  }

  async interruptWorktreeConversation(
    _worktree: WorktreeSnapshot,
  ): Promise<WorktreeConversationResult<AgentsUiInterruptResponse>> {
    return ok({ conversationId: "thread-1", turnId: "codex-turn-1", interrupted: true, streaming: true });
  }
}

/** The agent pane: what was typed into it and how many times it got C-c. */
class FakeTerminal implements AgentTerminal {
  readonly typed: { text: string; submitDelayMs: number }[] = [];
  interrupts = 0;
  windowOpen = true;
  failure: string | null = null;

  async resolveTarget(_worktreeId: string): Promise<TerminalAttachTarget> {
    if (!this.windowOpen) throw new Error("No open tmux window found for worktree: feature");
    return { ownerSessionName: "wm-project", windowName: "wm-feature" };
  }

  async sendPrompt(
    _worktreeId: string,
    _target: TerminalAttachTarget,
    text: string,
    submitDelayMs: number,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.failure) return { ok: false, error: this.failure };
    this.typed.push({ text, submitDelayMs });
    return { ok: true };
  }

  async interrupt(_target: TerminalAttachTarget): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.failure) return { ok: false, error: this.failure };
    this.interrupts += 1;
    return { ok: true };
  }
}

interface HarnessOptions {
  agent?: AgentId | null;
  mux?: boolean;
  runtime?: RuntimeKind;
  conversationId?: string;
  activeTurnId?: string | null;
  profile?: string;
}

function makeProfile(runtime: RuntimeKind): ProfileConfig {
  return { runtime, envPassthrough: [], panes: [], yolo: true, systemPrompt: "Be brief." };
}

interface Harness {
  service: AgentMessageService;
  projectRuntime: ProjectRuntime;
  metas: Map<string, WorktreeMeta>;
  claude: FakeClaudeCliGateway;
  claudeStream: ClaudeConversationStreamService;
  claudeConversations: FakeClaudeConversations;
  codexConversations: FakeCodexConversations;
  terminal: FakeTerminal;
  lifecycle: () => string | undefined;
  terminalStale: () => { meta: boolean | undefined; runtime: boolean | undefined };
}

function setup(options: HarnessOptions = {}): Harness {
  const agent = options.agent === undefined ? "claude" : options.agent;
  const runtimeKind = options.runtime ?? "host";
  const projectRuntime = new ProjectRuntime();
  projectRuntime.upsertWorktree({
    worktreeId: WORKTREE_ID,
    branch: "feature",
    path: WORKTREE_PATH,
    profile: "default",
    agentName: agent,
    runtime: runtimeKind,
  });
  const metas = new Map<string, WorktreeMeta>([
    [
      GIT_DIR,
      {
        schemaVersion: 1,
        worktreeId: WORKTREE_ID,
        branch: "feature",
        createdAt: "2026-12-01T00:00:00.000Z",
        profile: options.profile ?? "default",
        agent: agent ?? "claude",
        runtime: runtimeKind,
        startupEnvValues: {},
      },
    ],
  ]);
  const claude = new FakeClaudeCliGateway();
  const claudeStream = new ClaudeConversationStreamService({ claude });
  const claudeConversations = new FakeClaudeConversations(
    options.conversationId ?? "claude-session-1",
    options.activeTurnId ?? null,
  );
  const codexConversations = new FakeCodexConversations();
  const terminal = new FakeTerminal();

  /** Like the project snapshot: the dashboard status is the runtime agent lifecycle. */
  function snapshot(): WorktreeSnapshot {
    const state = projectRuntime.getWorktree(WORKTREE_ID);
    if (!state) throw new Error("worktree missing from runtime");
    return {
      id: WORKTREE_ID,
      branch: "feature",
      label: null,
      path: WORKTREE_PATH,
      dir: "feature",
      archived: false,
      profile: "default",
      agentName: agent,
      agentLabel: null,
      agentTerminalStale: state.agentTerminalStale,
      agentMode: "terminal",
      agentWaiting: false,
      mux: options.mux ?? true,
      dirty: false,
      unpushed: false,
      paneCount: 1,
      status: state.agent.lifecycle,
      elapsed: "1m",
      services: [],
      prs: [],
      linearIssue: null,
      creation: null,
      source: "ui",
      oneshot: null,
      oneshotOutcome: null,
      tabs: [],
      activeTabId: null,
    };
  }

  const service = new AgentMessageService({
    config: { profiles: { default: makeProfile(runtimeKind) } },
    git: { resolveWorktreeGitDir: async (cwd) => `${cwd}/.git` },
    projectRuntime,
    codexConversations,
    claudeConversations,
    claudeStream,
    terminal,
    findWorktree: async (worktreeId) => (worktreeId === WORKTREE_ID ? snapshot() : null),
    resolveChatSupport: (worktree, action) =>
      resolveAgentChatSupport({
        agentId: worktree.agentName,
        agentLabel: worktree.agentLabel,
        agent: worktree.agentName ? getAgentDefinition({}, worktree.agentName) : null,
        action,
      }),
    readMeta: async (gitDir) => metas.get(gitDir) ?? null,
    writeMeta: async (gitDir, meta) => {
      metas.set(gitDir, meta);
    },
  });

  function lifecycle(): string | undefined {
    return projectRuntime.getWorktree(WORKTREE_ID)?.agent.lifecycle;
  }

  function terminalStale(): { meta: boolean | undefined; runtime: boolean | undefined } {
    return {
      meta: metas.get(GIT_DIR)?.agentTerminalStale,
      runtime: projectRuntime.getWorktree(WORKTREE_ID)?.agentTerminalStale,
    };
  }

  return {
    service,
    projectRuntime,
    metas,
    claude,
    claudeStream,
    claudeConversations,
    codexConversations,
    terminal,
    lifecycle,
    terminalStale,
  };
}

function expectOk<T>(result: WorktreeConversationResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.status}: ${result.error}`);
  return result.data;
}

describe("AgentMessageService.sendMessage through an owned Claude run", () => {
  it("starts a new session for a pending conversation, marks the agent running and the terminal stale", async () => {
    const h = setup({ conversationId: `claude-pending:${WORKTREE_PATH}` });

    const data = expectOk(await h.service.sendMessage(WORKTREE_ID, "Ship it"));

    expect(data.streaming).toBe(true);
    expect(data.running).toBe(true);
    expect(data.turnId.startsWith("claude-turn:")).toBe(true);
    expect(data.conversationId).toBe(h.claudeConversations.conversationId);
    expect(data.conversationId.startsWith("claude-pending:")).toBe(false);
    expect(h.claude.params).toMatchObject({
      cwd: WORKTREE_PATH,
      prompt: "Ship it",
      sessionId: data.conversationId,
      permissionMode: "bypassPermissions",
    });
    expect(h.claude.params?.systemPrompt?.startsWith("Be brief.")).toBe(true);
    expect(h.claudeStream.hasActiveRun(data.conversationId)).toBe(true);
    expect(h.lifecycle()).toBe("running");
    expect(h.terminalStale()).toEqual({ meta: true, runtime: true });
  });

  it("resumes an existing session with the system prompt again", async () => {
    const h = setup({ conversationId: "claude-session-1" });

    const data = expectOk(await h.service.sendMessage(WORKTREE_ID, "Continue"));

    expect(data.conversationId).toBe("claude-session-1");
    expect(h.claude.params?.resumeSessionId).toBe("claude-session-1");
    expect(h.claude.params?.sessionId).toBeUndefined();
    expect(h.claude.params?.systemPrompt?.startsWith("Be brief.")).toBe(true);
  });

  it("rejects a message while the run is busy, and accepts one again once it settles", async () => {
    const h = setup();
    expectOk(await h.service.sendMessage(WORKTREE_ID, "first"));

    expect(await h.service.sendMessage(WORKTREE_ID, "second")).toEqual({
      ok: false,
      status: 409,
      error: BUSY_MESSAGE,
    });
    expect(h.claude.params?.prompt).toBe("first");

    h.claude.settle();
    expect(h.lifecycle()).toBe("stopped");

    expectOk(await h.service.sendMessage(WORKTREE_ID, "third"));
    expect(h.claude.params?.prompt).toBe("third");
    expect(h.lifecycle()).toBe("running");
  });

  it("starts one session for two concurrent messages on a pending conversation, rejecting the second as busy", async () => {
    const h = setup({ conversationId: `claude-pending:${WORKTREE_PATH}` });

    const [first, second] = await Promise.all([
      h.service.sendMessage(WORKTREE_ID, "first"),
      h.service.sendMessage(WORKTREE_ID, "second"),
    ]);

    expect(expectOk(first).conversationId).toBe(h.claudeConversations.conversationId);
    expect(second).toEqual({ ok: false, status: 409, error: BUSY_MESSAGE });
    expect(h.claude.prompts).toEqual(["first"]);
  });

  it("rejects a message while the agent runs in the terminal, without starting a run", async () => {
    const h = setup();
    h.projectRuntime.applyEvent({ type: "agent_status_changed", worktreeId: WORKTREE_ID, lifecycle: "starting" });

    expect(await h.service.sendMessage(WORKTREE_ID, "hi")).toEqual({ ok: false, status: 409, error: BUSY_MESSAGE });
    expect(h.claude.params).toBeNull();
  });

  it("marks the agent stopped when the run fails", async () => {
    const h = setup();
    expectOk(await h.service.sendMessage(WORKTREE_ID, "hi"));

    h.claude.fail("claude exited with code 1");

    expect(h.lifecycle()).toBe("stopped");
  });

  it("interrupts the owned run and marks the agent stopped", async () => {
    const h = setup();
    const sent = expectOk(await h.service.sendMessage(WORKTREE_ID, "hi"));

    expect(await h.service.interrupt(WORKTREE_ID)).toEqual({
      ok: true,
      data: { conversationId: sent.conversationId, turnId: sent.turnId, interrupted: true, streaming: true },
    });
    expect(h.claude.interrupted).toBe(true);
    expect(h.lifecycle()).toBe("stopped");
    expect(h.terminal.interrupts).toBe(0);
  });

  it("passes a failed session save through without starting a run", async () => {
    const h = setup({ conversationId: `claude-pending:${WORKTREE_PATH}` });
    h.claudeConversations.saveFailure = { status: 500, error: "Failed to write worktree metadata" };

    expect(await h.service.sendMessage(WORKTREE_ID, "hi")).toEqual({
      ok: false,
      status: 500,
      error: "Failed to write worktree metadata",
    });
    expect(h.claude.params).toBeNull();
    expect(h.lifecycle()).toBe("closed");
  });

  it("maps a run that fails to start to 409 and leaves the agent lifecycle alone", async () => {
    const h = setup();
    h.claude.spawnError = "spawn claude ENOENT";

    expect(await h.service.sendMessage(WORKTREE_ID, "hi")).toEqual({
      ok: false,
      status: 409,
      error: "spawn claude ENOENT",
    });
    expect(h.lifecycle()).toBe("closed");
    expect(h.terminalStale()).toEqual({ meta: undefined, runtime: false });
  });

  it("reports missing worktree metadata and a missing profile", async () => {
    const noMeta = setup();
    noMeta.metas.clear();
    expect(await noMeta.service.sendMessage(WORKTREE_ID, "hi")).toEqual({
      ok: false,
      status: 409,
      error: "Worktree metadata is missing",
    });

    const noProfile = setup({ profile: "gone" });
    expect(await noProfile.service.sendMessage(WORKTREE_ID, "hi")).toEqual({
      ok: false,
      status: 409,
      error: "Profile is missing for Claude web chat: gone",
    });
  });
});

describe("AgentMessageService tmux fallback for Claude", () => {
  it("types the message into the agent pane when the profile does not stream", async () => {
    const h = setup({ runtime: "docker" });

    const data = expectOk(await h.service.sendMessage(WORKTREE_ID, "hello pane"));

    expect(data.streaming).toBe(false);
    expect(data.conversationId).toBe("claude-session-1");
    expect(data.turnId.startsWith("tmux:")).toBe(true);
    expect(h.terminal.typed).toEqual([{ text: "hello pane", submitDelayMs: 0 }]);
    expect(h.claude.params).toBeNull();
    expect(h.lifecycle()).toBe("closed");
    expect(h.terminalStale()).toEqual({ meta: undefined, runtime: false });
  });

  it("types into the pane even while the agent is busy, since the terminal queues the message", async () => {
    const h = setup({ runtime: "docker" });
    h.projectRuntime.applyEvent({ type: "agent_status_changed", worktreeId: WORKTREE_ID, lifecycle: "running" });

    expectOk(await h.service.sendMessage(WORKTREE_ID, "queued"));
    expect(h.terminal.typed).toEqual([{ text: "queued", submitDelayMs: 0 }]);
  });

  it("sends C-c to the pane when no owned run is active, reusing the conversation's active turn", async () => {
    const h = setup({ activeTurnId: "turn-from-history" });

    expect(await h.service.interrupt(WORKTREE_ID)).toEqual({
      ok: true,
      data: { conversationId: "claude-session-1", turnId: "turn-from-history", interrupted: true, streaming: false },
    });
    expect(h.terminal.interrupts).toBe(1);
  });

  it("maps a closed tmux window to 409 and a failed send-keys to 503", async () => {
    const closed = setup({ runtime: "docker" });
    closed.terminal.windowOpen = false;
    expect(await closed.service.sendMessage(WORKTREE_ID, "hi")).toEqual({
      ok: false,
      status: 409,
      error: "No open tmux window found for worktree: feature",
    });

    const failing = setup({ runtime: "docker" });
    failing.terminal.failure = "send-keys failed";
    expect(await failing.service.sendMessage(WORKTREE_ID, "hi")).toEqual({
      ok: false,
      status: 503,
      error: "send-keys failed",
    });
    expect(await failing.service.interrupt(WORKTREE_ID)).toEqual({
      ok: false,
      status: 503,
      error: "send-keys failed",
    });
  });
});

describe("AgentMessageService for Codex", () => {
  it("sends and interrupts through the app-server and marks the terminal stale", async () => {
    const h = setup({ agent: "codex" });

    expect(await h.service.sendMessage(WORKTREE_ID, "build")).toEqual({
      ok: true,
      data: { conversationId: "thread-1", turnId: "codex-turn-1", running: true, streaming: true },
    });
    expect(h.codexConversations.sent).toEqual(["build"]);
    expect(h.terminalStale()).toEqual({ meta: true, runtime: true });

    expect(await h.service.interrupt(WORKTREE_ID)).toEqual({
      ok: true,
      data: { conversationId: "thread-1", turnId: "codex-turn-1", interrupted: true, streaming: true },
    });
    expect(h.claude.params).toBeNull();
    expect(h.terminal.typed).toEqual([]);
    expect(h.terminal.interrupts).toBe(0);
  });

  it("passes app-server failures through and leaves the terminal fresh", async () => {
    const h = setup({ agent: "codex" });
    h.codexConversations.failure = { status: 409, error: "Codex web chat requires a yolo profile" };

    expect(await h.service.sendMessage(WORKTREE_ID, "build")).toEqual({
      ok: false,
      status: 409,
      error: "Codex web chat requires a yolo profile",
    });
    expect(h.terminalStale()).toEqual({ meta: undefined, runtime: false });
  });
});

describe("AgentMessageService target checks", () => {
  it("returns 404 for an unknown worktree", async () => {
    const h = setup();
    const notFound = { ok: false, status: 404, error: "Worktree not found: wt_missing" } as const;
    expect(await h.service.sendMessage("wt_missing", "hi")).toEqual(notFound);
    expect(await h.service.interrupt("wt_missing")).toEqual(notFound);
  });

  it("returns 409 when the worktree is not open in the dashboard", async () => {
    const h = setup({ mux: false });
    expect(await h.service.sendMessage(WORKTREE_ID, "hi")).toEqual({
      ok: false,
      status: 409,
      error: "Open this worktree in the main dashboard before sending messages here",
    });
    expect(await h.service.interrupt(WORKTREE_ID)).toEqual({
      ok: false,
      status: 409,
      error: "Open this worktree in the main dashboard before interrupting it here",
    });
  });

  it("returns 409 when the worktree has no agent", async () => {
    const h = setup({ agent: null });
    expect(await h.service.sendMessage(WORKTREE_ID, "hi")).toEqual({
      ok: false,
      status: 409,
      error: "This worktree has no agent configured",
    });
  });
});
