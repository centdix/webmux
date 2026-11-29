import { AgentsUiConversationEventSchema, createProjectApi, describeOneshotOutcome, projectApiBasePath, projectApiPaths, type ProjectApi, type AgentSummary, type AgentsUiConversationMessage, type AgentsUiConversationEvent, type AgentsUiWorktreeConversationResponse, type CreateWorktreeRequest, type OneshotOutcome, type ProjectWorktreeSnapshot } from "@webmux/api-contract";
import { CommandUsageError, findWorktreeOrNull, formatServerError, readOptionValue, resolveServedProjectPrefix, serverOrigin, waitForWorktree } from "./shared";

// The server mounts each project under `/api/projects/<prefix>`. `runOneshot`
// resolves the served project once and stashes it here so every helper (api
// calls + the agents WebSocket) targets the right project.
let oneshotProject: string | null = null;
function requireOneshotProject(): string {
  if (oneshotProject === null) throw new Error("oneshot project not resolved");
  return oneshotProject;
}
function oneshotApi(port: number): ProjectApi {
  return createProjectApi(requireOneshotProject(), { origin: serverOrigin(port) });
}

export interface ParsedOneshotCommand {
  branch: string | null;
  prompt: string | null;
  resume: boolean;
  body: CreateWorktreeRequest;
  keepOpen: boolean;
}

export function getOneshotUsage(): string {
  return [
    "Usage:",
    "  webmux oneshot [branch] --prompt <text> [--agent <id>] [--base <branch>] [--profile <name>]",
    "                          [--env KEY=VALUE]... [--keep-open]",
    "  webmux oneshot --resume <branch> --prompt <text>",
    "",
    "Runs an agent worktree start-to-finish, streaming the conversation to stdout.",
    "Does not change the focused tmux session. The server-side oneshot watcher",
    "closes the worktree session once the agent finishes — even if this CLI is",
    "killed mid-run.",
    "Opening the worktree in the browser and interacting with it disarms the watcher.",
    "",
    "Exit codes: 0 if the agent opened a PR / the user took over via the browser;",
    "1 if the agent went idle without opening a PR; 130 on Ctrl-C (worktree keeps",
    "running, resume with `webmux oneshot --resume <branch>`).",
    "",
    "Options:",
    "  --resume <branch>        Resume an existing local worktree instead of creating one",
    "  --prompt <text>          Initial agent prompt (required; follow-up nudge when --resume)",
    "  --agent <id>             Agent id to launch",
    "  --base <branch>          Base branch for a new worktree (defaults to config)",
    "  --profile <name>         Worktree profile from .webmux.yaml",
    "  --env KEY=VALUE          Runtime env override (repeatable)",
    "  --keep-open              Don't auto-close the worktree session when the agent finishes",
    "  --help                   Show this help message",
  ].join("\n");
}

export function parseOneshotArgs(args: string[]): ParsedOneshotCommand | null {
  const body: CreateWorktreeRequest = {};
  const envOverrides: Record<string, string> = {};
  let branch: string | null = null;
  let prompt: string | null = null;
  let resume = false;
  let resumeBranch: string | null = null;
  let keepOpen = false;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg) continue;

    if (arg === "--help" || arg === "-h") return null;

    if (arg === "--resume" || arg.startsWith("--resume=")) {
      const { value, nextIndex } = readOptionValue(args, index, "--resume");
      resume = true;
      resumeBranch = value.trim();
      index = nextIndex;
      continue;
    }

    if (arg === "--prompt" || arg.startsWith("--prompt=")) {
      const { value, nextIndex } = readOptionValue(args, index, "--prompt");
      prompt = value;
      index = nextIndex;
      continue;
    }

    if (arg === "--agent" || arg.startsWith("--agent=")) {
      const { value, nextIndex } = readOptionValue(args, index, "--agent");
      body.agent = value.trim();
      index = nextIndex;
      continue;
    }

    if (arg === "--base" || arg.startsWith("--base=")) {
      const { value, nextIndex } = readOptionValue(args, index, "--base");
      body.baseBranch = value;
      index = nextIndex;
      continue;
    }

    if (arg === "--profile" || arg.startsWith("--profile=")) {
      const { value, nextIndex } = readOptionValue(args, index, "--profile");
      body.profile = value;
      index = nextIndex;
      continue;
    }

    if (arg === "--env" || arg.startsWith("--env=")) {
      const { value, nextIndex } = readOptionValue(args, index, "--env");
      const sep = value.indexOf("=");
      if (sep <= 0) throw new CommandUsageError("--env must use KEY=VALUE");
      envOverrides[value.slice(0, sep)] = value.slice(sep + 1);
      index = nextIndex;
      continue;
    }

    if (arg === "--keep-open") {
      keepOpen = true;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new CommandUsageError(`Unknown option: ${arg}`);
    }

    if (branch) {
      throw new CommandUsageError(`Unexpected argument: ${arg}`);
    }

    branch = arg;
  }

  if (resume) {
    if (!resumeBranch) throw new CommandUsageError("--resume requires a branch name");
    if (branch && branch !== resumeBranch) {
      throw new CommandUsageError("Cannot pass both a positional branch and --resume");
    }
    // Resuming without a follow-up prompt is broken for Claude: `claude --continue`
    // never fires UserPromptSubmit, so lifecycle stays "closed" and the CLI just
    // times out at 60s. Codex works because `codex resume --last` fires SessionStart
    // unconditionally, but cross-agent parity wins here. Use the dashboard to
    // re-attach an existing session without nudging the agent.
    if (!prompt) {
      throw new CommandUsageError("--resume requires --prompt; use the dashboard to re-attach without re-prompting");
    }
    branch = resumeBranch;
  }

  if (!resume && !prompt) {
    throw new CommandUsageError("oneshot requires --prompt");
  }

  if (branch) body.branch = branch;
  if (prompt) body.prompt = prompt;
  if (Object.keys(envOverrides).length > 0) body.envOverrides = envOverrides;

  return {
    branch,
    prompt,
    resume,
    body,
    keepOpen,
  };
}

interface ConversationPrintState {
  printedMessageIds: Set<string>;
  streamingItemId: string | null;
  streamingText: string;
  streamingTurnId: string | null;
  streamingNeedsHeader: boolean;
  lastStreamRevision: number;
}

function timestamp(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatLogLine(role: string, text: string): string {
  return `[${timestamp()}] [${role}] ${text}`;
}

// Per-tool key to surface in the compact one-liner (e.g., Bash → command,
// Read → file_path). Tools not listed fall back to a generic summary.
const TOOL_PRIMARY_KEY: Record<string, string[]> = {
  bash: ["command"],
  bashoutput: ["bash_id"],
  killshell: ["shell_id"],
  read: ["file_path"],
  edit: ["file_path"],
  multiedit: ["file_path"],
  write: ["file_path"],
  notebookedit: ["notebook_path"],
  glob: ["pattern"],
  grep: ["pattern"],
  webfetch: ["url"],
  websearch: ["query"],
  task: ["description", "subagent_type"],
  exitplanmode: ["plan"],
};

function truncateInline(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= limit) return collapsed;
  return `${collapsed.slice(0, limit)}…`;
}

function summarizeToolInput(toolName: string, jsonText: string): string {
  let input: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(jsonText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      input = parsed as Record<string, unknown>;
    }
  } catch {
    return truncateInline(jsonText, 100);
  }
  if (!input) return truncateInline(jsonText, 100);

  if (toolName.toLowerCase() === "askuserquestion" && Array.isArray(input.questions)) {
    const headers: string[] = [];
    for (const question of input.questions) {
      if (question && typeof question === "object" && !Array.isArray(question)) {
        const header = (question as Record<string, unknown>).header;
        if (typeof header === "string") headers.push(header);
      }
    }
    if (headers.length > 0) return truncateInline(headers.join(", "), 120);
  }

  const keys = TOOL_PRIMARY_KEY[toolName.toLowerCase()];
  if (keys) {
    const values: string[] = [];
    for (const key of keys) {
      const v = input[key];
      if (typeof v === "string" && v.length > 0) values.push(v);
    }
    if (values.length > 0) return truncateInline(values.join(" "), 120);
  }

  // Generic fallback: surface short string fields as key=value pairs.
  const parts: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") parts.push(`${key}=${truncateInline(value, 40)}`);
  }
  if (parts.length === 0) return "";
  return truncateInline(parts.join(" "), 120);
}

function summarizeToolResult(text: string): string {
  const lines = text.split("\n").map((l) => l.trimEnd()).filter((l) => l.length > 0);
  if (lines.length === 0) return "(empty)";
  const first = truncateInline(lines[0]!, 200);
  return lines.length > 1 ? `${first} (+${lines.length - 1} lines)` : first;
}

function formatConversationLine(message: AgentsUiConversationMessage): string {
  const kind = message.kind ?? "text";
  if (kind === "toolUse") {
    const tool = message.toolName ?? "tool";
    const summary = summarizeToolInput(tool, message.text);
    return `[${timestamp()}] ● ${tool}(${summary})`;
  }
  if (kind === "toolResult") {
    return `[${timestamp()}]   ⎿ ${summarizeToolResult(message.text)}`;
  }
  return formatLogLine(message.role, message.text);
}

function flushStreamingLine(state: ConversationPrintState): void {
  if (state.streamingItemId !== null) {
    process.stdout.write("\n");
    state.streamingItemId = null;
    state.streamingText = "";
    state.streamingTurnId = null;
    state.streamingNeedsHeader = false;
  }
}

function messageKind(message: AgentsUiConversationMessage): NonNullable<AgentsUiConversationMessage["kind"]> {
  return message.kind ?? "text";
}

function isSameStreamingMessage(
  state: ConversationPrintState,
  message: AgentsUiConversationMessage,
): boolean {
  if (state.streamingItemId === null) return false;
  if (state.streamingItemId === message.id) return true;
  if (message.role !== "assistant" || messageKind(message) !== "text") return false;
  if (state.streamingText.length === 0) return false;
  return message.turnId === state.streamingTurnId
    && (state.streamingText.startsWith(message.text) || message.text.startsWith(state.streamingText));
}

function printNewMessages(
  state: ConversationPrintState,
  messages: AgentsUiConversationMessage[],
): void {
  for (const message of messages) {
    if (state.printedMessageIds.has(message.id)) continue;
    if (isSameStreamingMessage(state, message)) {
      // Streaming has been printing this incrementally; mark printed and finish line if completed.
      state.printedMessageIds.add(message.id);
      if (message.status === "completed") flushStreamingLine(state);
      continue;
    }
    flushStreamingLine(state);
    if (message.text.trim().length === 0) {
      state.printedMessageIds.add(message.id);
      continue;
    }
    process.stdout.write(`${formatConversationLine(message)}\n`);
    state.printedMessageIds.add(message.id);
  }
}

function handleConversationEvent(
  event: AgentsUiConversationEvent,
  state: ConversationPrintState,
  stderr: (line: string) => void,
): void {
  if (event.type === "messageDelta") {
    if (event.revision <= state.lastStreamRevision) return;
    state.lastStreamRevision = event.revision;
    if (state.streamingItemId !== event.itemId) {
      flushStreamingLine(state);
      state.streamingItemId = event.itemId;
      state.streamingText = "";
      state.streamingTurnId = event.turnId;
      state.streamingNeedsHeader = true;
    }
    if (state.streamingNeedsHeader) {
      process.stdout.write(`[${timestamp()}] [assistant] `);
      state.streamingNeedsHeader = false;
    }
    process.stdout.write(event.delta);
    state.streamingText += event.delta;
    return;
  }
  if (event.type === "messageUpsert") {
    if (event.revision <= state.lastStreamRevision) return;
    state.lastStreamRevision = event.revision;
    printNewMessages(state, [event.message]);
    return;
  }
  if (event.type === "conversationStatus") {
    if (event.revision <= state.lastStreamRevision) return;
    state.lastStreamRevision = event.revision;
    if (!event.running) flushStreamingLine(state);
    return;
  }
  if (event.type === "error") {
    flushStreamingLine(state);
    stderr(`[${timestamp()}] [error] ${event.message}`);
    return;
  }
}

// Cap reconnects so a permanently-down server can't leave the CLI hanging
// silently. We reset the counter on every successful `open` — only consecutive
// failed attempts (no `open` in between) count toward the limit. 30 × 2s
// gives ~1min to ride out normal restarts (deploy, bun --hot, sleep/wake).
const MAX_CONSECUTIVE_RECONNECTS = 30;
// Surface a stderr warning early so a long-running disconnect isn't silent,
// then again midway so the user has signal during the silent window before fatal.
const RECONNECT_WARN_AT: readonly [number, number] = [3, 15];

function streamConversation(
  worktreeId: string,
  port: number,
  state: ConversationPrintState,
  stderr: (line: string) => void,
  onFatal: (reason: string) => void,
): { close: () => void } {
  let closed = false;
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveFailures = 0;

  const connect = (): void => {
    if (closed) return;
    const url = `ws://localhost:${port}${projectApiBasePath(requireOneshotProject())}${projectApiPaths.streamAgentsWorktreeConversation.replace(":id", encodeURIComponent(worktreeId))}`;
    const ws = new WebSocket(url);
    socket = ws;
    ws.addEventListener("open", () => {
      consecutiveFailures = 0;
      state.lastStreamRevision = 0;
    });
    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      try {
        const parsed = AgentsUiConversationEventSchema.parse(JSON.parse(event.data));
        handleConversationEvent(parsed, state, stderr);
      } catch {
        stderr(`[${timestamp()}] [error] received malformed conversation stream data`);
      }
    });
    ws.addEventListener("close", () => {
      socket = null;
      if (closed) return;
      consecutiveFailures += 1;
      if (RECONNECT_WARN_AT.includes(consecutiveFailures)) {
        stderr(`[${timestamp()}] [warn] webmux server unreachable, retrying (${consecutiveFailures}/${MAX_CONSECUTIVE_RECONNECTS})`);
      }
      if (consecutiveFailures >= MAX_CONSECUTIVE_RECONNECTS) {
        closed = true;
        onFatal(`webmux server unreachable after ${consecutiveFailures} reconnect attempts`);
        return;
      }
      reconnectTimer = setTimeout(connect, 2000);
    });
    ws.addEventListener("error", () => {
      // Close handler will trigger reconnect.
    });
  };

  connect();

  return {
    close: () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        socket.close();
      }
    },
  };
}

interface PollState {
  seenPrUrls: Set<string>;
  seenMergedUrls: Set<string>;
  sawWorktree: boolean;
  /** True once the snapshot showed the run armed. */
  sawArmed: boolean;
  /** Consecutive readings disarmed with no outcome, after `sawArmed`. */
  disarmedWithoutOutcomeReadings: number;
}

/** How the CLI reports the run outcome decided by the server-side oneshot watcher. */
function reportOneshotOutcome(outcome: OneshotOutcome): { stream: "stdout" | "stderr"; line: string; exitCode: number } {
  const description = describeOneshotOutcome(outcome);
  return outcome.kind === "agentFinished" && !outcome.prOpened
    ? { stream: "stderr", line: `[error] ${description}`, exitCode: 1 }
    : { stream: "stdout", line: `[event] ${description} — exiting`, exitCode: 0 };
}

function recordPrEvents(
  state: PollState,
  worktree: ProjectWorktreeSnapshot,
  onPrEvent: (line: string) => void,
): void {
  for (const pr of worktree.prs) {
    if (!state.seenPrUrls.has(pr.url)) {
      state.seenPrUrls.add(pr.url);
      onPrEvent(`PR #${pr.number} opened: ${pr.url}`);
    }
    if (pr.state === "merged" && !state.seenMergedUrls.has(pr.url)) {
      state.seenMergedUrls.add(pr.url);
      onPrEvent(`PR #${pr.number} merged: ${pr.url}`);
    }
  }
}

function pollProjectState(
  worktreeId: string,
  port: number,
  state: PollState,
  callbacks: {
    onWorktreeRemoved: () => void;
    onPrEvent: (line: string) => void;
    onOutcome: (outcome: OneshotOutcome) => void;
    onDisarmedWithoutOutcome: () => void;
  },
): { stop: () => void } {
  const api = oneshotApi(port);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const response = await api.fetchWorktrees();
      const worktree = response.worktrees.find((w: ProjectWorktreeSnapshot) => w.id === worktreeId);
      if (!worktree) {
        if (state.sawWorktree) {
          callbacks.onWorktreeRemoved();
          return;
        }
      } else {
        state.sawWorktree = true;
        recordPrEvents(state, worktree, callbacks.onPrEvent);
        // The server-side oneshot watcher decides when and how the run ended.
        if (worktree.oneshotOutcome) {
          callbacks.onOutcome(worktree.oneshotOutcome);
          return;
        }
        // Disarmed with no outcome (a server without outcomes, or a lost meta
        // write): nothing will ever end the run, so give up after a second reading.
        if (worktree.oneshot) {
          state.sawArmed = true;
          state.disarmedWithoutOutcomeReadings = 0;
        } else if (state.sawArmed) {
          state.disarmedWithoutOutcomeReadings += 1;
          if (state.disarmedWithoutOutcomeReadings >= 2) {
            callbacks.onDisarmedWithoutOutcome();
            return;
          }
        }
      }
    } catch {
      // Server may be momentarily unreachable; retry next tick.
    }
    timer = setTimeout(tick, 3000);
  };

  void tick();

  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/** Whether this agent has a transcript the dashboard can stream. Unknown agents answer "no". */
export function agentStreamsConversation(agents: AgentSummary[], agentName: string | null): boolean {
  if (!agentName) return false;
  return agents.some((agent) => agent.id === agentName && agent.capabilities.conversationHistory);
}

/** Lookup failures answer "no": printing no transcript beats failing an otherwise healthy run. */
async function agentHasConversationHistory(agentName: string | null, port: number): Promise<boolean> {
  if (!agentName) return false;
  try {
    return agentStreamsConversation((await oneshotApi(port).fetchConfig()).agents, agentName);
  } catch {
    return false;
  }
}

function printConversationHistory(
  initial: AgentsUiWorktreeConversationResponse,
  state: ConversationPrintState,
): void {
  printNewMessages(state, initial.conversation.messages);
}

/**
 * Polls `fetchAgentsWorktreeConversationHistory` on an interval and feeds new
 * messages through the same `printNewMessages` path the WS uses. Claude uses
 * this only as a fallback for terminal-routed runs that cannot publish live WS
 * deltas.
 */
function pollConversationHistory(
  worktreeId: string,
  port: number,
  state: ConversationPrintState,
): { stop: () => void } {
  const api = oneshotApi(port);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const response = await api.fetchAgentsWorktreeConversationHistory({ params: { id: worktreeId } });
      printNewMessages(state, response.conversation.messages);
    } catch {
      // History may briefly 4xx during initialization — keep polling.
    }
    if (!stopped) timer = setTimeout(tick, 2000);
  };

  void tick();

  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

export interface OneshotDependencies {
  resolveServedProject?: (port: number) => Promise<string>;
  /** The id of the worktree on a branch, null when none (see `findWorktreeOrNull`). */
  findWorktreeId?: (branch: string) => Promise<string | null>;
}

export async function runOneshot(parsed: ParsedOneshotCommand, port: number, deps: OneshotDependencies = {}): Promise<number> {
  const stdout = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  const stderr = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };

  try {
    oneshotProject = await (deps.resolveServedProject ?? resolveServedProjectPrefix)(port);
  } catch (error) {
    stderr(`[${timestamp()}] [error] ${formatServerError(error, port)}`);
    return 1;
  }
  const api = oneshotApi(port);
  let branch = parsed.branch;
  let worktreeId: string | null = null;
  const body: CreateWorktreeRequest = { ...parsed.body };

  try {
    // If a worktree already exists for this branch, open it and send the
    // prompt as a follow-up. Claude's --continue keeps the existing JSONL session.
    const findWorktreeId = deps.findWorktreeId ?? (async (name: string) => (await findWorktreeOrNull(api, name))?.id ?? null);
    const existingWorktreeId = branch ? await findWorktreeId(branch) : null;

    // Hand the server the close responsibility so the run can finish
    // safely even if this CLI is killed. The watcher disarms itself the moment
    // a user interacts with the session in the browser.
    const oneshotConfig = { autoCloseOnDone: !parsed.keepOpen };

    if (parsed.resume || existingWorktreeId) {
      if (!branch) throw new Error("resume requires a branch name");
      if (!existingWorktreeId) throw new Error(`Worktree not found: ${branch}`);
      worktreeId = existingWorktreeId;
      const reason = parsed.resume ? "resuming" : `worktree exists, resuming ${branch}`;
      stdout(`[${timestamp()}] [event] ${reason}`);
      // Pass the prompt directly to the agent's CLI (`claude --continue
      // <prompt>` / `codex resume --last -- <prompt>`) so it's processed
      // before the TUI starts. Avoids the paste/Enter race against Claude's
      // input loop.
      await api.openWorktree({
        params: { id: worktreeId },
        body: {
          ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
          oneshot: oneshotConfig,
        },
      });
      if (parsed.prompt) stdout(`[${timestamp()}] [event] sent prompt`);
    } else {
      stdout(`[${timestamp()}] [event] creating worktree${branch ? ` ${branch}` : ""}...`);
      const result = await api.createWorktree({
        body: { ...body, source: "oneshot", oneshot: oneshotConfig },
      });
      ({ branch, worktreeId } = result.worktrees[0]);
      stdout(`[${timestamp()}] [event] created ${branch}`);
    }
  } catch (error) {
    stderr(`[${timestamp()}] [error] ${formatServerError(error, port)}`);
    return 1;
  }

  if (!branch || !worktreeId) {
    stderr(`[${timestamp()}] [error] could not resolve branch`);
    return 1;
  }

  // `closed` is the default lifecycle for a freshly upserted worktree before
  // the agent's first event arrives — don't treat it as ready in that window or
  // the watcher (also driven by `closed`) and our own poller could race on
  // a cold-start session.
  const worktree = await waitForWorktree(
    oneshotApi(port),
    worktreeId,
    ({ worktree }) => worktree && worktree.mux && worktree.status !== "creating" && worktree.status !== "closed" ? worktree : null,
    { intervalMs: 500, timeoutMs: 60_000 },
  );
  if (!worktree) {
    stderr(`[${timestamp()}] [error] timed out waiting for ${branch} session to start`);
    return 1;
  }

  const conversationState: ConversationPrintState = {
    printedMessageIds: new Set(),
    streamingItemId: null,
    streamingText: "",
    streamingTurnId: null,
    streamingNeedsHeader: false,
    lastStreamRevision: 0,
  };

  // Agents without a readable transcript (opencode, pi, custom agents) have no conversation to
  // stream: the server rejects the socket, so opening it would retry itself into a failure.
  // The run is still driven to completion by the project-state poller below.
  const streamsConversation = await agentHasConversationHistory(worktree.agentName, port);
  if (!streamsConversation) {
    stdout(`[${timestamp()}] [event] ${worktree.agentLabel ?? "this agent"} has no readable transcript — reporting run events only`);
  }

  // Print initial history once before opening the WS so the user sees their prompt right away.
  if (streamsConversation) {
    try {
      const initial = await api.fetchAgentsWorktreeConversationHistory({ params: { id: worktreeId } });
      printConversationHistory(initial, conversationState);
    } catch {
      // History may not exist yet on a fresh worktree — fall through to streaming.
    }
  }

  let resolveExit!: (code: number) => void;
  const exitPromise = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  let exiting = false;
  let stream: { close: () => void } | null = null;
  let historyPoller: { stop: () => void } | null = null;
  let poller: { stop: () => void } | null = null;
  const finalize = (code: number): void => {
    if (exiting) return;
    exiting = true;
    stream?.close();
    historyPoller?.stop();
    poller?.stop();
    flushStreamingLine(conversationState);
    resolveExit(code);
  };

  if (streamsConversation) {
    stream = streamConversation(worktreeId, port, conversationState, stderr, (reason) => {
      stderr(`[${timestamp()}] [fatal] ${reason}`);
      finalize(1);
    });
  }
  // History polling is only needed for Claude — Codex publishes live deltas via WS,
  // so polling there just spams the server every 2s for no benefit. Claude also
  // streams over WS now, but polling remains a fallback for terminal-routed runs.
  if (worktree.agentName === "claude") {
    historyPoller = pollConversationHistory(worktreeId, port, conversationState);
  }

  const pollState: PollState = {
    seenPrUrls: new Set(),
    seenMergedUrls: new Set(),
    sawWorktree: false,
    sawArmed: false,
    disarmedWithoutOutcomeReadings: 0,
  };

  poller = pollProjectState(worktreeId, port, pollState, {
    onWorktreeRemoved: () => {
      stdout(`[${timestamp()}] [event] worktree removed — exiting`);
      finalize(0);
    },
    onPrEvent: (line) => {
      flushStreamingLine(conversationState);
      stdout(`[${timestamp()}] [event] ${line}`);
    },
    onOutcome: (outcome) => {
      flushStreamingLine(conversationState);
      const { stream, line, exitCode } = reportOneshotOutcome(outcome);
      (stream === "stdout" ? stdout : stderr)(`[${timestamp()}] ${line}`);
      finalize(exitCode);
    },
    onDisarmedWithoutOutcome: () => {
      flushStreamingLine(conversationState);
      stderr(`[${timestamp()}] [error] oneshot watcher disarmed without an outcome`);
      finalize(1);
    },
  });

  const onSignal = (): void => {
    stdout(`\n[${timestamp()}] [event] interrupted — worktree ${branch} keeps running`);
    stdout(`[${timestamp()}] [event] resume with: webmux oneshot --resume ${branch}`);
    finalize(130);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const finalExit = await exitPromise;
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);

  // Auto-close is driven by the server-side oneshot
  // watcher (see backend/src/services/oneshot-watcher-service.ts). The CLI
  // armed the watcher on create/open via `oneshot: { ... }` in the request
  // body, so the run can finish safely even if this CLI is killed.

  return finalExit;
}

export async function runOneshotCommand(args: string[], port: number): Promise<number> {
  let parsed: ParsedOneshotCommand | null;
  try {
    parsed = parseOneshotArgs(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(getOneshotUsage());
    return 1;
  }

  if (!parsed) {
    console.log(getOneshotUsage());
    return 0;
  }

  return await runOneshot(parsed, port);
}
