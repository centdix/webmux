import { log } from "../lib/log";
import { stripProjectEnv } from "./project-env";
import { buildExactWindowTarget } from "./tmux";

interface PtyProcess {
  pid: number;
  terminal: {
    write: (data: string) => number;
    resize: (cols: number, rows: number) => void;
    close: () => void;
  };
  exited: Promise<number>;
  kill: () => void;
}

interface SpawnPtyOptions {
  env: Record<string, string>;
  cols: number;
  rows: number;
  onData: (data: Uint8Array) => void;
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

type SpawnPtyProcess = (args: string[], opts: SpawnPtyOptions) => PtyProcess;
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
}

interface AttachArgsOptions {
  gName: string;
  windowName: string;
  ownerSessionName: string;
  initialPane?: number;
}

export interface TerminalAttachTarget {
  ownerSessionName: string;
  windowName: string;
}

const textDecoder = new TextDecoder();

const defaultSpawnPtyProcess: SpawnPtyProcess = (args, { env, cols, rows, onData }) => {
  // Inline terminal options (unlike a prebuilt Bun.Terminal) make the PTY the child's
  // controlling tty, so a resize delivers SIGWINCH to the tmux client.
  const proc = Bun.spawn(args, { env, terminal: { cols, rows, data: (_terminal, data) => onData(data) } });
  const { terminal } = proc;
  if (!terminal) throw new Error("Bun.spawn did not attach a terminal");
  return { pid: proc.pid, terminal, exited: proc.exited, kill: () => proc.kill() };
};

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

export function setTerminalAdapterDependenciesForTests(
  deps: {
    spawnPtyProcess?: SpawnPtyProcess;
    spawnTmuxProcess?: SpawnTmuxProcess;
    sleep?: Sleep;
    spawnSyncCommand?: SpawnSyncCommand;
  } = {},
): void {
  spawnPtyProcess = deps.spawnPtyProcess ?? defaultSpawnPtyProcess;
  spawnTmuxProcess = deps.spawnTmuxProcess ?? defaultSpawnTmuxProcess;
  sleep = deps.sleep ?? defaultSleep;
  spawnSyncCommand = deps.spawnSyncCommand ?? defaultSpawnSyncCommand;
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

function buildAttachArgs(opts: AttachArgsOptions): string[] {
  const windowTarget = buildExactWindowTarget(opts.gName, opts.windowName);
  const paneTarget = `${windowTarget}.${opts.initialPane ?? 0}`;
  // One tmux client runs the whole setup and the attach: each extra tmux process costs a
  // fork+connect, which adds up to seconds on a loaded machine. tmux stops a `;` sequence
  // at the first failing command and exits non-zero, so a failed setup never attaches.
  const commands = [
    ["new-session", "-d", "-s", opts.gName, "-t", opts.ownerSessionName],
    ["set-option", "-t", opts.gName, "mouse", "on"],
    ["set-option", "-t", opts.gName, "set-clipboard", "on"],
    // The dashboard shows windows in its own UI; the tmux status bar only takes a row
    ["set-option", "-t", opts.gName, "status", "off"],
    ["select-window", "-t", windowTarget],
    // A past `resize-window` leaves the window `manual`, which would ignore PTY resizes
    ["set-option", "-w", "-t", windowTarget, "window-size", "latest"],
    // Unzoom if a previous session left a pane zoomed (zoom state is shared across grouped sessions).
    // No -t: the window is current, and quoting its name into the command string breaks on `'`.
    ["if-shell", "-F", "-t", windowTarget, "#{window_zoomed_flag}", "resize-pane -Z"],
    ["select-pane", "-t", paneTarget],
    // On mobile, zoom the selected pane to fill the window
    ...(opts.initialPane !== undefined ? [["resize-pane", "-Z", "-t", paneTarget]] : []),
    ["attach-session", "-t", opts.gName],
  ];
  return ["tmux", ...commands.flatMap((command, i) => (i === 0 ? command : [";", ...command]))];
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
    const result = spawnSyncCommand(["tmux", "list-sessions", "-F", "#{session_name}"], {
      stdout: "pipe",
      stderr: "pipe",
    });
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
  initialPane?: number,
): Promise<void> {
  log.debug(`[term] attach(${attachId}) cols=${cols} rows=${rows} existing=${sessions.has(attachId)}`);
  if (sessions.has(attachId)) {
    await detach(attachId);
  }

  const gName = groupedName();
  log.debug(
    `[term] attach(${attachId}) ownerSession=${target.ownerSessionName} gName=${gName} window=${target.windowName}`,
  );

  const decoder = new TextDecoder();
  const proc = spawnPtyProcess(
    buildAttachArgs({
      gName,
      ownerSessionName: target.ownerSessionName,
      windowName: target.windowName,
      initialPane,
    }),
    {
      env: { ...stripProjectEnv(Bun.env), TERM: "xterm-256color" },
      cols,
      rows,
      onData: (data) => {
        if (session.cancelled) return;
        const str = decoder.decode(data, { stream: true });
        if (!str) return;
        session.scrollbackBytes += data.byteLength;
        session.scrollback.push({ text: str, bytes: data.byteLength });
        while (session.scrollbackBytes > MAX_SCROLLBACK_BYTES && session.scrollback.length > 0) {
          session.scrollbackBytes -= session.scrollback.shift()!.bytes;
        }
        session.onData?.(str);
      },
    },
  );

  const session: TerminalSession = {
    proc,
    groupedSessionName: gName,
    windowName: target.windowName,
    scrollback: [],
    scrollbackBytes: 0,
    onData: null,
    onExit: null,
    cancelled: false,
  };

  sessions.set(attachId, session);
  log.debug(`[term] attach(${attachId}) spawned pid=${proc.pid}`);

  proc.exited.then((exitCode) => {
    log.debug(`[term] proc exited(${attachId}) pid=${proc.pid} code=${exitCode}`);
    proc.terminal.close();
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
  session.proc.terminal.close();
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
    session.proc.terminal.write(data);
  } catch (err) {
    log.error(`[term] write(${attachId}) terminal closed`, err);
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

export function resize(attachId: string, cols: number, rows: number): void {
  // The tmux client follows its tty size, and `window-size latest` makes the window follow it.
  sessions.get(attachId)?.proc.terminal.resize(cols, rows);
}

export function getScrollback(attachId: string): string {
  return (
    sessions
      .get(attachId)
      ?.scrollback.map((chunk) => chunk.text)
      .join("") ?? ""
  );
}

export function setCallbacks(
  attachId: string,
  onData: (data: string) => void,
  onExit: (exitCode: number) => void,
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
      return {
        ok: false,
        error: `send-keys preamble failed${preambleResult.stderr ? `: ${preambleResult.stderr}` : ""}`,
      };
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
