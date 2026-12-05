import { log } from "../lib/log";
import { stripProjectEnv } from "./project-env";
import { buildExactWindowTarget } from "./tmux";

interface PtyProcess {
  pid: number;
  stdin: {
    write: (data: Uint8Array) => void;
    flush: () => void;
  };
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill: () => void;
}

interface TmuxProcess {
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill: () => void;
}

interface SpawnSyncResult {
  exitCode: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

type SpawnPtyProcess = (args: string[], env: Record<string, string>) => PtyProcess;
type SpawnTmuxProcess = (args: string[], opts?: { stdin?: Uint8Array }) => TmuxProcess;
type Sleep = (ms: number) => Promise<void>;
type SpawnSyncCommand = (
  args: string[],
  opts?: {
    env?: Record<string, string>;
    stdout?: "pipe" | "ignore";
    stderr?: "pipe" | "ignore";
  },
) => SpawnSyncResult;

interface TerminalSession {
  proc: PtyProcess;
  groupedSessionName: string;
  windowName: string;
  scrollback: { text: string; bytes: number }[];
  scrollbackBytes: number;
  onData: ((data: string) => void) | null;
  onExit: ((exitCode: number) => void) | null;
  cancelled: boolean;
  /** False until tmux attach-session first draws; resizes before that would race the setup. */
  drawn: boolean;
  pendingSize: { cols: number; rows: number } | null;
}

interface AttachCmdOptions {
  gName: string;
  windowName: string;
  ownerSessionName: string;
  cols: number;
  rows: number;
  initialPane?: number;
}

export interface TerminalAttachTarget {
  ownerSessionName: string;
  windowName: string;
}

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

const defaultSpawnPtyProcess: SpawnPtyProcess = (args, env) =>
  Bun.spawn(args, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });

const defaultSpawnTmuxProcess: SpawnTmuxProcess = (args, opts = {}) =>
  Bun.spawn(args, {
    stdin: opts.stdin ?? "ignore",
    stdout: "ignore",
    stderr: "pipe",
    // Strip the launch project's `.env` keys: if one of these commands is ever
    // the first to reach a not-yet-running server it must not birth it with
    // another project's secrets in the global env (see project-env.ts).
    env: stripProjectEnv(Bun.env),
  });
const defaultSleep: Sleep = (ms) => Bun.sleep(ms);

const defaultSpawnSyncCommand: SpawnSyncCommand = (args, opts = {}) => {
  const result = Bun.spawnSync(args, { ...opts, env: opts.env ?? stripProjectEnv(Bun.env) });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout ?? new Uint8Array(),
    stderr: result.stderr ?? new Uint8Array(),
  };
};

let spawnPtyProcess: SpawnPtyProcess = defaultSpawnPtyProcess;
let spawnTmuxProcess: SpawnTmuxProcess = defaultSpawnTmuxProcess;
let sleep: Sleep = defaultSleep;
let spawnSyncCommand: SpawnSyncCommand = defaultSpawnSyncCommand;

export function setTerminalAdapterDependenciesForTests(deps: {
  spawnPtyProcess?: SpawnPtyProcess;
  spawnTmuxProcess?: SpawnTmuxProcess;
  sleep?: Sleep;
  spawnSyncCommand?: SpawnSyncCommand;
} = {}): void {
  spawnPtyProcess = deps.spawnPtyProcess ?? defaultSpawnPtyProcess;
  spawnTmuxProcess = deps.spawnTmuxProcess ?? defaultSpawnTmuxProcess;
  sleep = deps.sleep ?? defaultSleep;
  spawnSyncCommand = deps.spawnSyncCommand ?? defaultSpawnSyncCommand;
}

/** Resolve which PTY wrapper to use for spawning terminal sessions.
 *  Returns the command builder, or null if no suitable wrapper is found. */
function detectPtyWrapper(): "script" | "python3" | null {
  if (process.platform === "darwin") return "python3";
  // Linux: prefer `script` (lighter), fall back to python3
  const scriptResult = spawnSyncCommand(["which", "script"], { stdout: "ignore", stderr: "ignore" });
  if (scriptResult.exitCode === 0) return "script";
  const py3Result = spawnSyncCommand(["which", "python3"], { stdout: "ignore", stderr: "ignore" });
  if (py3Result.exitCode === 0) return "python3";
  return null;
}

const ptyWrapper = detectPtyWrapper();

function buildPtyArgs(cmd: string): string[] {
  if (ptyWrapper === "python3") {
    return ["python3", "-c", "import pty,sys;pty.spawn(sys.argv[1:])", "bash", "-c", cmd];
  }
  if (ptyWrapper === "script") {
    return ["script", "-q", "-c", cmd, "/dev/null"];
  }
  throw new Error(
    "No PTY wrapper found. Install util-linux (provides 'script') or python3, then restart the server."
  );
}

// Scope session names per backend instance using the backend port so multiple
// backends sharing the same tmux server don't collide or kill each other's sessions.
const DASH_PORT = Bun.env.PORT || "5111";
const SESSION_PREFIX = `wm-dash-${DASH_PORT}-`;
const MAX_SCROLLBACK_BYTES = 1 * 1024 * 1024; // 1 MB
const TMUX_TIMEOUT_MS = 5_000;
const sessions = new Map<string, TerminalSession>();
let sessionCounter = 0;

function groupedName(): string {
  return `${SESSION_PREFIX}${++sessionCounter}`;
}

function buildAttachCmd(opts: AttachCmdOptions): string {
  const windowTarget = buildExactWindowTarget(opts.gName, opts.windowName);
  const paneTarget = `${windowTarget}.${opts.initialPane ?? 0}`;
  // One tmux client runs the whole setup: each extra tmux process costs a fork+connect,
  // which adds up to seconds on a loaded machine. tmux stops a `;` sequence at the
  // first failing command and exits non-zero, so `&&` still guards the attach.
  const setup = [
    `new-session -d -s "${opts.gName}" -t "${opts.ownerSessionName}"`,
    `set-option -t "${opts.ownerSessionName}" window-size latest`,
    `set-option -t "${opts.gName}" mouse on`,
    `set-option -t "${opts.gName}" set-clipboard on`,
    // The dashboard shows windows in its own UI; the tmux status bar only takes a row
    `set-option -t "${opts.gName}" status off`,
    `select-window -t "${windowTarget}"`,
    // Unzoom if a previous session left a pane zoomed (zoom state is shared across grouped sessions)
    `if-shell -F -t "${windowTarget}" "#{window_zoomed_flag}" "resize-pane -Z -t '${windowTarget}'"`,
    `select-pane -t "${paneTarget}"`,
    // On mobile, zoom the selected pane to fill the window
    ...(opts.initialPane !== undefined ? [`resize-pane -Z -t "${paneTarget}"`] : []),
  ].join(" \\; ");
  return [
    `tmux ${setup}`,
    `stty rows ${opts.rows} cols ${opts.cols}`,
    `exec tmux attach-session -t "${opts.gName}"`,
  ].join(" && ");
}

async function tmuxExec(
  args: string[],
  opts: { stdin?: Uint8Array } = {},
): Promise<{ exitCode: number; stderr: string }> {
  const proc = spawnTmuxProcess(args, opts);

  const timeout = Bun.sleep(TMUX_TIMEOUT_MS).then(() => {
    proc.kill();
    return "timeout" as const;
  });

  const result = await Promise.race([proc.exited, timeout]);
  if (result === "timeout") {
    return { exitCode: -1, stderr: `timed out after ${TMUX_TIMEOUT_MS}ms` };
  }

  const stderr = (await new Response(proc.stderr).text()).trim();
  return { exitCode: result, stderr };
}

/** Kill any orphaned wm-dash-* tmux sessions left from previous server runs. */
export function cleanupStaleSessions(): void {
  try {
    const result = spawnSyncCommand(
      ["tmux", "list-sessions", "-F", "#{session_name}"],
      { stdout: "pipe", stderr: "pipe" }
    );
    if (result.exitCode !== 0) return;
    const lines = textDecoder.decode(result.stdout).trim().split("\n");
    for (const name of lines) {
      if (name.startsWith(SESSION_PREFIX)) {
        spawnSyncCommand(["tmux", "kill-session", "-t", name]);
      }
    }
  } catch {
    // No tmux server running
  }
}

/** Kill a tmux session by name, logging unexpected failures. */
async function killTmuxSession(name: string): Promise<void> {
  const result = await tmuxExec(["tmux", "kill-session", "-t", name]);
  if (result.exitCode !== 0 && !result.stderr.includes("can't find session")) {
    log.warn(`[term] killTmuxSession(${name}) exit=${result.exitCode} ${result.stderr}`);
  }
}

export async function attach(
  attachId: string,
  target: TerminalAttachTarget,
  cols: number,
  rows: number,
  initialPane?: number
): Promise<void> {
  log.debug(`[term] attach(${attachId}) cols=${cols} rows=${rows} existing=${sessions.has(attachId)}`);
  if (sessions.has(attachId)) {
    await detach(attachId);
  }

  const gName = groupedName();
  log.debug(
    `[term] attach(${attachId}) ownerSession=${target.ownerSessionName} gName=${gName} window=${target.windowName}`,
  );

  const cmd = buildAttachCmd({
    gName,
    ownerSessionName: target.ownerSessionName,
    windowName: target.windowName,
    cols,
    rows,
    initialPane,
  });

  const proc = spawnPtyProcess(buildPtyArgs(cmd), { ...stripProjectEnv(Bun.env), TERM: "xterm-256color" });

  const session: TerminalSession = {
    proc,
    groupedSessionName: gName,
    windowName: target.windowName,
    scrollback: [],
    scrollbackBytes: 0,
    onData: null,
    onExit: null,
    cancelled: false,
    drawn: false,
    pendingSize: null,
  };

  sessions.set(attachId, session);
  log.debug(`[term] attach(${attachId}) spawned pid=${proc.pid}`);

  // Read stdout → push to scrollback + callback
  (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        if (session.cancelled) break;
        const { done, value } = await reader.read();
        if (done) break;
        const str = decoder.decode(value, { stream: true });
        if (!session.drawn) {
          session.drawn = true;
          if (session.pendingSize) {
            const { cols: pendingCols, rows: pendingRows } = session.pendingSize;
            session.pendingSize = null;
            void resizeWindow(session, pendingCols, pendingRows);
          }
        }
        if (!str) continue;
        session.scrollbackBytes += value.byteLength;
        session.scrollback.push({ text: str, bytes: value.byteLength });
        while (session.scrollbackBytes > MAX_SCROLLBACK_BYTES && session.scrollback.length > 0) {
          session.scrollbackBytes -= session.scrollback.shift()!.bytes;
        }
        session.onData?.(str);
      }
    } catch (err) {
      // Stream closed normally — no action needed.
      // Log anything unexpected so it surfaces during debugging.
      if (!session.cancelled) {
        log.error(`[term] stdout reader error(${attachId})`, err);
      }
    }
  })();

  // Read stderr → log for diagnostics
  (async () => {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        log.debug(`[term] stderr(${attachId}): ${decoder.decode(value, { stream: true }).trimEnd()}`);
      }
    } catch { /* stream closed */ }
  })();

  proc.exited.then((exitCode) => {
    log.debug(`[term] proc exited(${attachId}) pid=${proc.pid} code=${exitCode}`);
    // Only clean up if this session is still the active one (not replaced by a new attach)
    if (sessions.get(attachId) === session) {
      session.onExit?.(exitCode);
      sessions.delete(attachId);
    } else {
      log.debug(`[term] proc exited(${attachId}) stale session, skipping cleanup`);
    }
    void killTmuxSession(gName);
  });
}

export async function detach(attachId: string): Promise<void> {
  const session = sessions.get(attachId);
  if (!session) {
    log.debug(`[term] detach(${attachId}) no session found`);
    return;
  }

  log.debug(`[term] detach(${attachId}) killing pid=${session.proc.pid} tmux=${session.groupedSessionName}`);
  session.cancelled = true;
  session.proc.kill();
  sessions.delete(attachId);

  await killTmuxSession(session.groupedSessionName);
}

export function write(attachId: string, data: string): void {
  const session = sessions.get(attachId);
  if (!session) {
    log.warn(`[term] write(${attachId}) NO SESSION - input dropped (${data.length} bytes)`);
    return;
  }
  try {
    session.proc.stdin.write(textEncoder.encode(data));
    session.proc.stdin.flush();
  } catch (err) {
    log.error(`[term] write(${attachId}) stdin closed`, err);
  }
}

/** Send raw hex bytes to the active tmux pane via `tmux send-keys -H`,
 *  bypassing tmux's input parser (needed for CSI u sequences). */
export async function sendKeys(attachId: string, hexBytes: string[]): Promise<void> {
  const session = sessions.get(attachId);
  if (!session) return;
  const windowTarget = buildExactWindowTarget(session.groupedSessionName, session.windowName);
  await tmuxExec(["tmux", "send-keys", "-t", windowTarget, "-H", ...hexBytes]);
}

async function resizeWindow(session: TerminalSession, cols: number, rows: number): Promise<void> {
  const windowTarget = buildExactWindowTarget(session.groupedSessionName, session.windowName);
  const result = await tmuxExec(["tmux", "resize-window", "-t", windowTarget, "-x", String(cols), "-y", String(rows)]);
  if (result.exitCode !== 0) log.warn(`[term] resize failed: ${result.stderr}`);
}

export async function resize(attachId: string, cols: number, rows: number): Promise<void> {
  const session = sessions.get(attachId);
  if (!session) return;
  if (!session.drawn) {
    // The grouped session may not exist yet, and the attach-session client would
    // override the window size anyway: apply the latest size once tmux draws.
    session.pendingSize = { cols, rows };
    return;
  }
  await resizeWindow(session, cols, rows);
}

export function getScrollback(attachId: string): string {
  return sessions.get(attachId)?.scrollback.map((chunk) => chunk.text).join("") ?? "";
}

export function setCallbacks(
  attachId: string,
  onData: (data: string) => void,
  onExit: (exitCode: number) => void
): void {
  const session = sessions.get(attachId);
  if (session) {
    session.onData = onData;
    session.onExit = onExit;
  }
}

export async function selectPane(attachId: string, paneIndex: number): Promise<void> {
  const session = sessions.get(attachId);
  if (!session) {
    log.debug(`[term] selectPane(${attachId}) no session found`);
    return;
  }
  const target = `${buildExactWindowTarget(session.groupedSessionName, session.windowName)}.${paneIndex}`;
  log.debug(`[term] selectPane(${attachId}) pane=${paneIndex} target=${target}`);
  const [r1, r2] = await Promise.all([
    tmuxExec(["tmux", "select-pane", "-t", target]),
    tmuxExec(["tmux", "resize-pane", "-Z", "-t", target]),
  ]);
  log.debug(`[term] selectPane(${attachId}) select=${r1.exitCode} zoom=${r2.exitCode}`);
}

export function clearCallbacks(attachId: string): void {
  const session = sessions.get(attachId);
  if (session) {
    session.onData = null;
    session.onExit = null;
  }
}

export async function sendPrompt(
  worktreeId: string,
  target: TerminalAttachTarget,
  text: string,
  paneIndex = 0,
  preamble?: string,
  submitDelayMs = 0,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const paneTarget = `${buildExactWindowTarget(target.ownerSessionName, target.windowName)}.${paneIndex}`;
  log.debug(`[term] sendPrompt(${worktreeId}) target=${paneTarget} textBytes=${text.length}`);

  if (preamble) {
    const preambleResult = await tmuxExec(["tmux", "send-keys", "-t", paneTarget, "-l", "--", preamble]);
    if (preambleResult.exitCode !== 0) {
      return { ok: false, error: `send-keys preamble failed${preambleResult.stderr ? `: ${preambleResult.stderr}` : ""}` };
    }
  }

  const cleaned = text.replace(/\0/g, "");
  const bufferName = `wm-prompt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const load = await tmuxExec(["tmux", "load-buffer", "-b", bufferName, "-"], {
    stdin: new TextEncoder().encode(cleaned),
  });
  if (load.exitCode !== 0) {
    return { ok: false, error: `load-buffer failed${load.stderr ? `: ${load.stderr}` : ""}` };
  }

  const paste = await tmuxExec(["tmux", "paste-buffer", "-rp", "-b", bufferName, "-t", paneTarget, "-d"]);
  if (paste.exitCode !== 0) {
    return { ok: false, error: `paste-buffer failed${paste.stderr ? `: ${paste.stderr}` : ""}` };
  }

  if (submitDelayMs > 0) {
    await sleep(submitDelayMs);
  }

  const enter = await tmuxExec(["tmux", "send-keys", "-t", paneTarget, "Enter"]);
  if (enter.exitCode !== 0) {
    return { ok: false, error: `send-keys Enter failed${enter.stderr ? `: ${enter.stderr}` : ""}` };
  }

  return { ok: true };
}

export async function interruptPrompt(
  target: TerminalAttachTarget,
  paneIndex = 0,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const paneTarget = `${buildExactWindowTarget(target.ownerSessionName, target.windowName)}.${paneIndex}`;
  const result = await tmuxExec(["tmux", "send-keys", "-t", paneTarget, "C-c"]);
  if (result.exitCode !== 0) {
    return { ok: false, error: `send-keys C-c failed${result.stderr ? `: ${result.stderr}` : ""}` };
  }
  return { ok: true };
}
