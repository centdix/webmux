import {
  AgentsUiConversationEventSchema,
  createProjectApi,
  describeOneshotOutcome,
  projectApiBasePath,
  projectApiPaths,
  type ProjectApi,
  type AgentSummary,
  type AgentsUiConversationMessage,
  type AgentsUiConversationEvent,
  type AgentsUiWorktreeConversationResponse,
  type CreateWorktreeRequest,
  type OneshotOutcome,
  type ProjectWorktreeSnapshot,
} from "@webmux/api-contract";
import { commandWantsJson, getCommandUsage, parseCommandArgs, parseEnvOverrides } from "./commands";
import { reportError, toCliError } from "./errors";
import { EXIT_CODES, type ExitCode } from "./exit-codes";
import {
  buildMessageEvent,
  buildOutcomeEvent,
  endFromOutcome,
  formatNdjsonLine,
  type OneshotEnd,
  type OneshotEvent,
  type OneshotPr,
} from "./oneshot-events";
import { readProcessStdin, resolveStdinValues, type StdinReader } from "./stdin";
import {
  CommandUsageError,
  findWorktreeOrNull,
  NotFoundError,
  resolveServedProjectPrefix,
  serverOrigin,
  toServerError,
  waitForWorktree,
} from "./shared";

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
  /** The worktree to resume (a branch or an id), or the branch to create. */
  branch: string | null;
  prompt: string;
  body: CreateWorktreeRequest;
  keepOpen: boolean;
  json: boolean;
}

export function parseOneshotArgs(args: string[]): ParsedOneshotCommand | null {
  const parsed = parseCommandArgs("oneshot", args);
  if (!parsed) return null;

  const [positional, extra] = parsed.positionals;
  if (extra) throw new CommandUsageError(`Unexpected argument: ${extra}`);
  const branch = positional ?? null;
  const prompt = parsed.string("prompt") || null;
  if (!prompt) throw new CommandUsageError("oneshot requires --prompt");
  const envOverrides = parseEnvOverrides(parsed.strings("env"));

  const body: CreateWorktreeRequest = {};
  const agent = parsed.string("agent");
  if (agent !== undefined) body.agent = agent.trim();
  const baseBranch = parsed.string("base");
  if (baseBranch !== undefined) body.baseBranch = baseBranch;
  const profile = parsed.string("profile");
  if (profile !== undefined) body.profile = profile;
  if (branch) body.branch = branch;
  body.prompt = prompt;
  if (Object.keys(envOverrides).length > 0) body.envOverrides = envOverrides;

  return {
    branch,
    prompt,
    body,
    keepOpen: parsed.flag("keep-open"),
    json: parsed.flag("json"),
  };
}

/** Replaces a `-` prompt with stdin, in both the open prompt and the creation body. */
export async function resolveOneshotPrompt(
  parsed: ParsedOneshotCommand,
  readStdin: StdinReader = readProcessStdin,
): Promise<ParsedOneshotCommand> {
  const { prompt } = await resolveStdinValues({ prompt: parsed.prompt }, readStdin);
  if (!prompt) throw new CommandUsageError("oneshot requires a non-empty --prompt");
  return { ...parsed, prompt, body: { ...parsed.body, prompt } };
}

export interface ConversationPrintState {
  printedMessageIds: Set<string>;
  streamingItemId: string | null;
  streamingText: string;
  streamingTurnId: string | null;
  streamingNeedsHeader: boolean;
  lastStreamRevision: number;
  /** Set in `--json` mode: completed messages go here as events and nothing is streamed as text. */
  emit: ((event: OneshotEvent) => void) | null;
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
  const lines = text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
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

function isSameStreamingMessage(state: ConversationPrintState, message: AgentsUiConversationMessage): boolean {
  if (state.streamingItemId === null) return false;
  if (state.streamingItemId === message.id) return true;
  if (message.role !== "assistant" || messageKind(message) !== "text") return false;
  if (state.streamingText.length === 0) return false;
  return (
    message.turnId === state.streamingTurnId &&
    (state.streamingText.startsWith(message.text) || message.text.startsWith(state.streamingText))
  );
}

export function printNewMessages(state: ConversationPrintState, messages: AgentsUiConversationMessage[]): void {
  for (const message of messages) {
    if (state.printedMessageIds.has(message.id)) continue;
    if (state.emit) {
      if (message.status === "inProgress") continue;
      state.printedMessageIds.add(message.id);
      if (message.text.trim().length > 0) state.emit(buildMessageEvent(message));
      continue;
    }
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
    if (state.emit) return;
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
        stderr(
          `[${timestamp()}] [warn] webmux server unreachable, retrying (${consecutiveFailures}/${MAX_CONSECUTIVE_RECONNECTS})`,
        );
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
  /** The PRs of the latest snapshot. */
  prs: OneshotPr[];
  seenPrUrls: Set<string>;
  seenMergedUrls: Set<string>;
  sawWorktree: boolean;
  /** True once the snapshot showed the run armed. */
  sawArmed: boolean;
  /** Consecutive readings disarmed with no outcome, after `sawArmed`. */
  disarmedWithoutOutcomeReadings: number;
}

/** The text line printed when a run ends, and the stream it goes to; null for an interrupt, whose lines the signal handler prints. */
export function reportOneshotEnd(
  end: OneshotEnd,
  outcome: OneshotOutcome | null,
): { stream: "stdout" | "stderr"; line: string } | null {
  if (end.kind === "interrupted") return null;
  if (outcome) {
    const description = describeOneshotOutcome(outcome);
    return end.exitCode === EXIT_CODES.oneshotNoPr
      ? { stream: "stderr", line: `[error] ${description}` }
      : { stream: "stdout", line: `[event] ${description} — exiting` };
  }
  return end.kind === "worktreeRemoved"
    ? { stream: "stdout", line: "[event] worktree removed — exiting" }
    : { stream: "stderr", line: `[error] ${end.message ?? "run failed"}` };
}

function formatPrEventLine(pr: Extract<OneshotEvent, { type: "pr" }>): string {
  return `PR #${pr.number} ${pr.state}: ${pr.url}`;
}

function recordPrEvents(
  state: PollState,
  worktree: ProjectWorktreeSnapshot,
  onPrEvent: (event: Extract<OneshotEvent, { type: "pr" }>) => void,
): void {
  state.prs = worktree.prs.map(({ number, url, state }) => ({ number, url, state }));
  for (const pr of worktree.prs) {
    if (!state.seenPrUrls.has(pr.url)) {
      state.seenPrUrls.add(pr.url);
      onPrEvent({ type: "pr", number: pr.number, url: pr.url, state: "opened" });
    }
    if (pr.state === "merged" && !state.seenMergedUrls.has(pr.url)) {
      state.seenMergedUrls.add(pr.url);
      onPrEvent({ type: "pr", number: pr.number, url: pr.url, state: "merged" });
    }
  }
}

function pollProjectState(
  worktreeId: string,
  port: number,
  state: PollState,
  callbacks: {
    onWorktreeRemoved: () => void;
    onPrEvent: (event: Extract<OneshotEvent, { type: "pr" }>) => void;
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

function printConversationHistory(initial: AgentsUiWorktreeConversationResponse, state: ConversationPrintState): void {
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

/** A runtime worktree id: a UUID for worktrees webmux created, `u-<hash of path>` for unmanaged ones. */
const WORKTREE_ID_PATTERN = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|u-[0-9a-f]{16})$/i;

export interface OneshotDependencies {
  resolveServedProject?: (port: number) => Promise<string>;
  /** The worktree a branch or an id names, null when none (see `findWorktreeOrNull`). */
  findWorktree?: (ref: string) => Promise<ProjectWorktreeSnapshot | null>;
}

/** A failure before the run starts: text on stderr, or with `--json` one outcome line on stdout. */
function reportOneshotFailure(
  error: unknown,
  json: boolean,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
): ExitCode {
  if (!json) return reportError(error, { command: "oneshot", stdout, stderr });
  const { code, message } = toCliError(error);
  stdout(formatNdjsonLine(buildOutcomeEvent({ kind: "error", exitCode: code, message }, [])));
  return code;
}

export async function runOneshot(
  parsed: ParsedOneshotCommand,
  port: number,
  deps: OneshotDependencies = {},
): Promise<number> {
  // Signals are handled from the start: before the run starts an interrupt just
  // exits, after it the run ends through `finish`.
  let onInterrupt: () => void = () => {};
  const onSignal = (): void => onInterrupt();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    return await followOneshot(parsed, port, deps, (handler) => {
      onInterrupt = handler;
    });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function followOneshot(
  parsed: ParsedOneshotCommand,
  port: number,
  deps: OneshotDependencies,
  setInterruptHandler: (handler: () => void) => void,
): Promise<number> {
  const stdout = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  const stderr = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };
  const json = parsed.json;
  // With --json stdout carries only NDJSON events; the human lines move to stderr.
  const log = json ? stderr : stdout;
  const emit = json ? (event: OneshotEvent): void => stdout(formatNdjsonLine(event)) : null;

  const interrupted = Promise.withResolvers<null>();
  setInterruptHandler(() => interrupted.resolve(null));

  const start = async (): Promise<{ worktreeId: string; branch: string; resumed: boolean }> => {
    oneshotProject = await (deps.resolveServedProject ?? resolveServedProjectPrefix)(port);
    const api = oneshotApi(port);
    // If the worktree already exists, open it and send the prompt as a
    // follow-up. Claude's --continue keeps the existing JSONL session.
    const findWorktree = deps.findWorktree ?? ((ref: string) => findWorktreeOrNull(api, ref));
    const existing = parsed.branch ? await findWorktree(parsed.branch) : null;

    // Hand the server the close responsibility so the run can finish
    // safely even if this CLI is killed. The watcher disarms itself the moment
    // a user interacts with the session in the browser.
    const oneshotConfig = { autoCloseOnDone: !parsed.keepOpen };

    if (existing) {
      log(`[${timestamp()}] [event] worktree exists, resuming ${existing.branch}`);
      // Pass the prompt directly to the agent's CLI (`claude --continue
      // <prompt>` / `codex resume --last -- <prompt>`) so it's processed
      // before the TUI starts. Avoids the paste/Enter race against Claude's
      // input loop.
      await api.openWorktree({
        params: { id: existing.id },
        body: { prompt: parsed.prompt, oneshot: oneshotConfig },
      });
      log(`[${timestamp()}] [event] sent prompt`);
      return { worktreeId: existing.id, branch: existing.branch, resumed: true };
    }
    if (parsed.branch && WORKTREE_ID_PATTERN.test(parsed.branch)) {
      throw new NotFoundError(`Worktree not found: ${parsed.branch}`);
    }
    log(`[${timestamp()}] [event] creating worktree${parsed.branch ? ` ${parsed.branch}` : ""}...`);
    const result = await api.createWorktree({
      body: { ...parsed.body, source: "oneshot", oneshot: oneshotConfig },
    });
    const { branch, worktreeId } = result.worktrees[0];
    log(`[${timestamp()}] [event] created ${branch}`);
    return { worktreeId, branch, resumed: false };
  };

  let started: Awaited<ReturnType<typeof start>> | null;
  try {
    started = await Promise.race([start(), interrupted.promise]);
  } catch (error) {
    return reportOneshotFailure(toServerError(error, port), json, stdout, stderr);
  }
  if (!started) {
    log(`\n[${timestamp()}] [event] interrupted`);
    emit?.(buildOutcomeEvent({ kind: "interrupted", exitCode: EXIT_CODES.interrupted }, []));
    return EXIT_CODES.interrupted;
  }
  const { worktreeId, branch, resumed } = started;
  emit?.({ type: "started", worktree: worktreeId, branch, resumed });

  const api = oneshotApi(port);
  const pollState: PollState = {
    prs: [],
    seenPrUrls: new Set(),
    seenMergedUrls: new Set(),
    sawWorktree: false,
    sawArmed: false,
    disarmedWithoutOutcomeReadings: 0,
  };

  /** Ends the run: the human line, then in `--json` mode the closing outcome event. */
  const reportEnd = (end: OneshotEnd, outcome: OneshotOutcome | null): void => {
    const report = reportOneshotEnd(end, outcome);
    if (report) (report.stream === "stdout" ? log : stderr)(`[${timestamp()}] ${report.line}`);
    emit?.(buildOutcomeEvent(end, pollState.prs));
  };

  const conversationState: ConversationPrintState = {
    printedMessageIds: new Set(),
    streamingItemId: null,
    streamingText: "",
    streamingTurnId: null,
    streamingNeedsHeader: false,
    lastStreamRevision: 0,
    emit,
  };

  let resolveExit!: (code: number) => void;
  const exitPromise = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  let exiting = false;
  const abort = new AbortController();
  let stream: { close: () => void } | null = null;
  let historyPoller: { stop: () => void } | null = null;
  let poller: { stop: () => void } | null = null;
  const finish = (end: OneshotEnd, outcome: OneshotOutcome | null = null): void => {
    if (exiting) return;
    exiting = true;
    abort.abort();
    stream?.close();
    historyPoller?.stop();
    poller?.stop();
    flushStreamingLine(conversationState);
    reportEnd(end, outcome);
    resolveExit(end.exitCode);
  };

  setInterruptHandler(() => {
    log(`\n[${timestamp()}] [event] interrupted — worktree ${branch} keeps running`);
    log(`[${timestamp()}] [event] resume with: webmux oneshot ${branch} --prompt "…"`);
    finish({ kind: "interrupted", exitCode: EXIT_CODES.interrupted });
  });

  // `closed` is the default lifecycle for a freshly upserted worktree before
  // the agent's first event arrives — don't treat it as ready in that window or
  // the watcher (also driven by `closed`) and our own poller could race on
  // a cold-start session.
  const worktree = await waitForWorktree(
    api,
    worktreeId,
    ({ worktree }) =>
      worktree && worktree.mux && worktree.status !== "creating" && worktree.status !== "closed" ? worktree : null,
    { intervalMs: 500, timeoutMs: 60_000, signal: abort.signal },
  );
  if (!worktree) {
    finish({ kind: "error", exitCode: EXIT_CODES.failed, message: `timed out waiting for ${branch} session to start` });
    return await exitPromise;
  }

  // Agents without a readable transcript (opencode, pi, custom agents) have no conversation to
  // stream: the server rejects the socket, so opening it would retry itself into a failure.
  // The run is still driven to completion by the project-state poller below.
  const streamsConversation = await agentHasConversationHistory(worktree.agentName, port);
  if (exiting) return await exitPromise;
  if (!streamsConversation) {
    log(
      `[${timestamp()}] [event] ${worktree.agentLabel ?? "this agent"} has no readable transcript — reporting run events only`,
    );
  }

  // Print initial history once before opening the WS so the user sees their prompt right away.
  if (streamsConversation) {
    try {
      const initial = await api.fetchAgentsWorktreeConversationHistory({ params: { id: worktreeId } });
      if (!exiting) printConversationHistory(initial, conversationState);
    } catch {
      // History may not exist yet on a fresh worktree — fall through to streaming.
    }
  }
  if (exiting) return await exitPromise;

  if (streamsConversation) {
    stream = streamConversation(worktreeId, port, conversationState, stderr, (reason) => {
      finish({ kind: "error", exitCode: EXIT_CODES.unreachable, message: reason });
    });
  }
  // History polling is only needed for Claude — Codex publishes live deltas via WS,
  // so polling there just spams the server every 2s for no benefit. Claude also
  // streams over WS now, but polling remains a fallback for terminal-routed runs.
  if (worktree.agentName === "claude") {
    historyPoller = pollConversationHistory(worktreeId, port, conversationState);
  }

  poller = pollProjectState(worktreeId, port, pollState, {
    onWorktreeRemoved: () => {
      finish({ kind: "worktreeRemoved", exitCode: EXIT_CODES.oneshotEnded });
    },
    onPrEvent: (event) => {
      flushStreamingLine(conversationState);
      if (emit) emit(event);
      else stdout(`[${timestamp()}] [event] ${formatPrEventLine(event)}`);
    },
    onOutcome: (outcome) => {
      finish(endFromOutcome(outcome), outcome);
    },
    onDisarmedWithoutOutcome: () => {
      finish({ kind: "disarmed", exitCode: EXIT_CODES.failed, message: "oneshot watcher disarmed without an outcome" });
    },
  });

  // Auto-close is driven by the server-side oneshot
  // watcher (see backend/src/services/oneshot-watcher-service.ts). The CLI
  // armed the watcher on create/open via `oneshot: { ... }` in the request
  // body, so the run can finish safely even if this CLI is killed.
  return await exitPromise;
}

export async function runOneshotCommand(
  args: string[],
  port: number,
  { json = false, readStdin }: { json?: boolean; readStdin?: StdinReader } = {},
): Promise<number> {
  let parsed: ParsedOneshotCommand | null;
  try {
    parsed = parseOneshotArgs(args);
    if (parsed) parsed = await resolveOneshotPrompt({ ...parsed, json: parsed.json || json }, readStdin);
  } catch (error) {
    return reportOneshotFailure(
      error,
      json || commandWantsJson("oneshot", args),
      (line) => console.log(line),
      (line) => console.error(line),
    );
  }

  if (!parsed) {
    console.log(getCommandUsage("oneshot"));
    return 0;
  }

  return await runOneshot(parsed, port);
}
