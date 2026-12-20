import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import type { PaneSplit } from "../domain/config";
import type { WindowPane } from "../domain/worktree-panes";
import { createKeyedSerializer } from "../lib/async";
import { leakedProjectEnvKeys, stripProjectEnv } from "./project-env";

/** Stable identity anchor stamped on every webmux window. Window *names* track the branch and
 *  therefore drift when a branch is renamed; this option never does. */
export const WM_WORKTREE_ID_OPTION = "@wm_worktree_id";
/** Distinguishes a worktree's visible window from its hidden parked-tabs window (both carry the same id). */
export const WM_WINDOW_ROLE_OPTION = "@wm_window_role";
/** Per-pane label carrying the profile's pane template id. Pane *indexes* shift whenever a pane is
 *  added or removed, so anything addressing a pane by name resolves through this option instead.
 *  A pane option (not the pane title) because a shell prompt's OSC title sequence clobbers titles. */
export const WM_PANE_ID_OPTION = "@wm_pane_id";
/** The command a `webmux pane add` pane runs. Only such panes carry it, which tells them from profile panes. */
export const WM_PANE_CMD_OPTION = "@wm_pane_cmd";

/** Window option keeping the command of the pane labelled `label` readable after the pane closed. */
export function paneCommandWindowOption(label: string): string {
  return `${WM_PANE_CMD_OPTION}_${label}`;
}

export type TmuxWindowRole = "main" | "parking";

export interface TmuxWindowSummary {
  sessionName: string;
  windowName: string;
  paneCount: number;
  /** Value of WM_WORKTREE_ID_OPTION; null for windows webmux did not stamp. */
  worktreeId: string | null;
  role: TmuxWindowRole | null;
}

interface TmuxCommandMethods<R> {
  createWindow(opts: { sessionName: string; windowName: string; cwd: string; command?: string }): R;
  splitWindow(opts: { target: string; split: PaneSplit; sizePct?: number; cwd: string; command?: string }): R;
  setWindowOption(sessionName: string, windowName: string, option: string, value: string): R;
  setPaneOption(target: string, option: string, value: string): R;
  runCommand(target: string, command: string): R;
  selectPane(target: string): R;
}

export interface TmuxGateway extends TmuxCommandMethods<Promise<void>> {
  ensureServer(): Promise<void>;
  ensureSession(sessionName: string, cwd: string): Promise<void>;
  hasWindow(sessionName: string, windowName: string): Promise<boolean>;
  killWindow(sessionName: string, windowName: string): Promise<void>;
  renameWindow(sessionName: string, windowName: string, newName: string): Promise<void>;
  listWindows(): Promise<TmuxWindowSummary[]>;
  /** Resolve the tmux pane id (`%N`) currently occupying a target (e.g. a pane index). */
  getPaneId(target: string): Promise<string>;
  /** Create a detached "parked" pane that holds a tab's session off-screen, returning its pane id.
   *  Creates the parking window on first use, then splits it for subsequent panes. */
  createParkedPane(opts: {
    sessionName: string;
    parkingWindow: string;
    cwd: string;
    command: string;
    worktreeId: string;
  }): Promise<string>;
  /** Exchange the contents of two panes in place (used to bring a tab into the visible agent slot). */
  swapPanes(source: string, destination: string): Promise<void>;
  /** Remove a pane (used when deleting a tab). Tolerates an already-gone pane. */
  killPane(target: string): Promise<void>;
  /** Run every command `build` issues in a single tmux invocation: each tmux process
   *  costs a fork and a server connection. */
  batch(build: (tmux: TmuxBatch) => void): Promise<void>;
}

/** Panes `webmux pane` starts, reads and closes in a worktree's window. */
export interface TmuxPaneGateway {
  /** The window's panes; null when the window does not exist. */
  listPanes(windowTarget: string): Promise<WindowPane[] | null>;
  /** Create a worktree's main window (and its session if needed) with one pane that idles until
   *  {@link runPaneCommand} starts it; returns its pane id. For a chat-mode worktree's first pane (D7). */
  createIdleWindow(opts: { sessionName: string; windowName: string; worktreeId: string; cwd: string }): Promise<string>;
  /** Split `target` with a detached pane that idles until {@link runPaneCommand} starts it; returns its pane id. */
  splitIdlePane(opts: { target: string; split: PaneSplit; sizePct?: number; cwd: string }): Promise<string>;
  /** Set the pane's and its window's options, and (re)start the pane with `command`, dropping the
   *  output of an earlier run. Once the command exits, its output goes to the buffer `exitBuffer`
   *  and the pane closes. */
  runPaneCommand(
    paneId: string,
    opts: {
      cwd: string;
      command: string;
      options: Record<string, string>;
      windowOptions: Record<string, string>;
      exitBuffer: string;
    },
  ): Promise<void>;
  /** Keep the pane from saving its output and closing itself when its command exits. */
  cancelExitCapture(paneId: string): Promise<void>;
  resizePaneHeight(paneId: string, height: number): Promise<void>;
  /** The pane's screen and the `historyLines` lines above it, wrapped lines joined. */
  capturePane(paneId: string, historyLines: number): Promise<string>;
  killPane(target: string): Promise<void>;
  readWindowOption(windowTarget: string, option: string): Promise<string | null>;
  /** Ids (`@N`) of every window of the server. */
  listWindowIds(): Promise<string[]>;
  /** Buffer names, newest first. */
  listBufferNames(): Promise<string[]>;
  /** The buffer's contents; null when it does not exist. */
  readBuffer(name: string): Promise<string | null>;
  /** Tolerates an already-gone buffer. */
  deleteBuffer(name: string): Promise<void>;
}

/** The window options every worktree main window carries, set right after it is created. */
export function worktreeWindowOptions(worktreeId: string): Array<[option: string, value: string]> {
  return [
    ["pane-base-index", "0"],
    ["automatic-rename", "off"],
    ["allow-rename", "off"],
    // Stable identity: the window name tracks the branch and drifts on rename, this does not.
    [WM_WORKTREE_ID_OPTION, worktreeId],
    [WM_WINDOW_ROLE_OPTION, "main"],
  ];
}

/** The agent pane of a worktree's window, which a mode switch adds (terminal) or removes (chat). */
export interface TmuxAgentPaneGateway {
  /** The window's panes; null when the window does not exist. */
  listPanes(windowTarget: string): Promise<WindowPane[] | null>;
  /** Split a full-height pane off the left edge of `target`'s window, running `command`; returns its pane id. */
  splitLeftEdgePane(opts: { target: string; sizePct: number; cwd: string; command: string }): Promise<string>;
}

/** The commands a {@link TmuxGateway.batch} can queue. tmux stops a batch at the first failing command. */
export type TmuxBatch = TmuxCommandMethods<void>;

interface TmuxCommand {
  args: string[];
  action: string;
}

let cachedTmuxSpawnEnv: Record<string, string> | null = null;
let cachedUtf8Locale: string | null = null;
let globalEnvScrubbed = false;

/** Base environment for spawning tmux control commands, stripped of the launch
 *  project's `.env` keys (see {@link stripProjectEnv}). Whichever tmux command
 *  first starts the server fixes the global environment for the server's
 *  lifetime, so every tmux invocation must use the stripped env. Cached — the
 *  leaked keys are fixed at launch. When no project keys were loaded this is the
 *  full parent env (nothing to strip). */
function tmuxSpawnEnv(): Record<string, string> {
  return (cachedTmuxSpawnEnv ??= stripProjectEnv(Bun.env));
}

/** Choose the best UTF-8 locale from a `locale -a` listing, used only when the
 *  environment carries no UTF-8 locale of its own. Preference: a neutral
 *  `C.UTF-8`/`C.utf8` (no locale-specific collation/messages leak into panes),
 *  then `en_US.*`, then any UTF-8 locale the host reports. Returns the *exact*
 *  listed name so `setlocale` accepts it. This keeps the fallback valid across
 *  platforms — older macOS lacks `C.UTF-8` (but has `en_US.UTF-8`); minimal
 *  Linux images often lack `en_US.UTF-8` (but glibc >= 2.35 ships `C.UTF-8`).
 *  `C.UTF-8` is only the last-resort literal when nothing is listed. */
export function chooseUtf8Locale(available: string[]): string {
  const trimmed = available.map((entry) => entry.trim()).filter(Boolean);
  const byLower = new Map(trimmed.map((entry) => [entry.toLowerCase(), entry]));
  const preferred = ["c.utf-8", "c.utf8", "en_us.utf-8", "en_us.utf8"];
  return (
    preferred.map((key) => byLower.get(key)).find((entry): entry is string => Boolean(entry)) ??
    trimmed.find((entry) => /\.utf-?8$/i.test(entry)) ??
    "C.UTF-8"
  );
}

/** Best UTF-8 locale actually installed on this host (from `locale -a`), cached
 *  for the process lifetime. Falls back to a bare `C.UTF-8` if `locale(1)` can't
 *  be run. */
function detectUtf8Locale(): string {
  if (cachedUtf8Locale) return cachedUtf8Locale;
  let available: string[] = [];
  try {
    const result = Bun.spawnSync(["locale", "-a"], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode === 0) {
      available = new TextDecoder().decode(result.stdout).split("\n");
    }
  } catch {
    // locale(1) unavailable — fall back to the literal in chooseUtf8Locale.
  }
  return (cachedUtf8Locale = chooseUtf8Locale(available));
}

/** Pick a UTF-8 locale for tmux. Under a non-UTF-8 locale — e.g. a macOS launchd
 *  agent that inherits no `LANG`/`LC_*` — tmux rewrites the TAB byte in `-F`
 *  output as `_`, which silently breaks webmux's tab-delimited parsing of
 *  `list-windows` (every window drops, so every session looks closed). Keep a
 *  UTF-8 locale the environment already provides; otherwise use `fallback` (a
 *  UTF-8 locale detected on the host). */
export function pickTmuxLocale(env: Record<string, string | undefined>, fallback: string): string {
  const inherited = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  return /utf-?8/i.test(inherited) ? inherited : fallback;
}

async function runTmux(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  // Pass an explicit env — Bun.spawn treats it as the *complete* child
  // environment, not a merge — built from the project-stripped parent env, and
  // pin a UTF-8 locale so tmux keeps the TAB separator in `-F` output.
  const base = tmuxSpawnEnv();
  const proc = Bun.spawn(["tmux", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...base, LC_ALL: pickTmuxLocale(base, detectUtf8Locale()) },
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  return {
    stdout: stdout.trim(),
    stderr: stderr.trim(),
    exitCode,
  };
}

async function assertTmuxOk(args: string[], action: string): Promise<string> {
  const result = await runTmux(args);
  if (result.exitCode !== 0) {
    throw new Error(`${action} failed: ${result.stderr || `tmux ${args.join(" ")} exit ${result.exitCode}`}`);
  }
  return result.stdout;
}

/** Check-then-create sequences (has-session → new-session, has-window → new-window) must not
 *  interleave for one target, or two callers both see it missing and both create it.
 *  Module-level because several BunTmuxGateway instances share one tmux server. */
const serializeTmuxCreate = createKeyedSerializer();

/** Whether tmux failed because no server is running (so there are no sessions or windows). */
export function isTmuxNoServerError(message: string): boolean {
  return (
    message.includes("no server running") ||
    (message.includes("error connecting to") && message.includes("No such file or directory"))
  );
}

/** Whether tmux failed to split a pane because the window has no room left for one. */
export function isTmuxNoSpaceError(message: string): boolean {
  return message.includes("no space for new pane");
}

function isIgnorableKillWindowError(stderr: string): boolean {
  return stderr.includes("can't find window") || stderr.includes("can't find session") || isTmuxNoServerError(stderr);
}

export function sanitizeTmuxNameSegment(value: string, maxLength = 24): string {
  const sanitized = value
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  const trimmed = sanitized.slice(0, maxLength);
  return trimmed || "x";
}

export function buildProjectSessionName(projectRoot: string): string {
  const resolved = resolve(projectRoot);
  const base = sanitizeTmuxNameSegment(basename(resolved), 18);
  const hash = createHash("sha1").update(resolved).digest("hex").slice(0, 8);
  return `wm-${base}-${hash}`;
}

/** Target for the window named exactly `windowName`; without the `=`, tmux falls back to a
 *  window whose name merely starts with it (`wm-fix` would hit `wm-fix-2` or `wm-fix-tabs`). */
export function buildExactWindowTarget(sessionName: string, windowName: string): string {
  return `${sessionName}:=${windowName}`;
}

export function buildWorktreeWindowName(branch: string): string {
  return `wm-${branch}`;
}

/** Where the agent window of the worktree on `branch` lives, as webmux names it when it opens the worktree. */
export function buildWorktreeTmuxTarget(
  projectRoot: string,
  branch: string,
): { session: string; windowTarget: string } {
  const session = buildProjectSessionName(projectRoot);
  return { session, windowTarget: buildExactWindowTarget(session, buildWorktreeWindowName(branch)) };
}

/** Hidden window that holds a worktree's parked (inactive) tab panes. */
export function buildWorktreeParkingWindowName(branch: string): string {
  return `wm-${branch}-tabs`;
}

function parseWindowRole(raw: string): TmuxWindowRole | null {
  if (raw === "main" || raw === "parking") return raw;
  return null;
}

export function parseWindowSummaries(output: string): TmuxWindowSummary[] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      // An unset tmux user option renders as an empty field.
      const [sessionName = "", windowName = "", paneCountRaw = "0", worktreeId = "", role = ""] = line.split("\t");
      return {
        sessionName,
        windowName,
        paneCount: parseInt(paneCountRaw, 10) || 0,
        worktreeId: worktreeId.length > 0 ? worktreeId : null,
        role: parseWindowRole(role),
      };
    })
    .filter((entry) => entry.sessionName.length > 0 && entry.windowName.length > 0);
}

const PANE_FORMAT = [
  "#{pane_id}",
  "#{window_id}",
  "#{pane_index}",
  "#{pane_left}",
  "#{pane_top}",
  "#{pane_width}",
  "#{pane_height}",
  "#{pane_dead}",
  "#{pane_dead_status}",
  "#{pane_pid}",
  `#{${WM_PANE_ID_OPTION}}`,
  `#{${WM_PANE_CMD_OPTION}}`,
].join("\t");

export function parsePaneSummaries(output: string): WindowPane[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("%"))
    .map((line) => {
      const [
        paneId = "",
        windowId = "",
        index,
        left,
        top,
        width,
        height,
        dead,
        deadStatus = "",
        pid,
        label = "",
        command = "",
      ] = line.split("\t");
      return {
        paneId,
        windowId,
        index: Number(index),
        left: Number(left),
        top: Number(top),
        width: Number(width),
        height: Number(height),
        label: label || null,
        command: command || null,
        dead: dead === "1",
        exitStatus: deadStatus === "" ? null : Number(deadStatus),
        pid: Number(pid),
      };
    });
}

/** tmux ends the command at any argument ending in `;` and drops the `;`: escape it to keep it literal. */
function escapeTrailingSemicolon(arg: string): string {
  return arg.endsWith(";") ? `${arg.slice(0, -1)}\\;` : arg;
}

/** Builds the {@link TmuxBatch} commands and hands them to `run`, which runs them in order or queues them for a batch. */
class TmuxBatchCommands<R> implements TmuxCommandMethods<R> {
  constructor(private readonly runCommands: (commands: TmuxCommand[]) => R) {}

  private run(...commands: TmuxCommand[]): R {
    return this.runCommands(commands.map(({ args, action }) => ({ args: args.map(escapeTrailingSemicolon), action })));
  }

  createWindow(opts: { sessionName: string; windowName: string; cwd: string; command?: string }): R {
    const args = ["new-window", "-d", "-t", opts.sessionName, "-n", opts.windowName, "-c", opts.cwd];
    if (opts.command) args.push(opts.command);
    return this.run({ args, action: `create tmux window ${opts.sessionName}:${opts.windowName}` });
  }

  splitWindow(opts: { target: string; split: PaneSplit; sizePct?: number; cwd: string; command?: string }): R {
    const args = ["split-window", "-t", opts.target, opts.split === "right" ? "-h" : "-v", "-c", opts.cwd];
    if (opts.sizePct !== undefined) args.push("-l", `${opts.sizePct}%`);
    if (opts.command) args.push(opts.command);
    return this.run({ args, action: `split tmux window at ${opts.target}` });
  }

  setWindowOption(sessionName: string, windowName: string, option: string, value: string): R {
    return this.run({
      args: ["set-window-option", "-t", buildExactWindowTarget(sessionName, windowName), option, value],
      action: `set tmux option ${option} on ${sessionName}:${windowName}`,
    });
  }

  setPaneOption(target: string, option: string, value: string): R {
    return this.run({
      args: ["set-option", "-p", "-t", target, option, value],
      action: `set tmux pane option ${option} on ${target}`,
    });
  }

  runCommand(target: string, command: string): R {
    return this.run(
      { args: ["send-keys", "-t", target, "-l", "--", command], action: `send tmux command to ${target}` },
      { args: ["send-keys", "-t", target, "C-m"], action: `submit tmux command on ${target}` },
    );
  }

  selectPane(target: string): R {
    return this.run({ args: ["select-pane", "-t", target], action: `select tmux pane ${target}` });
  }
}

export class BunTmuxGateway
  extends TmuxBatchCommands<Promise<void>>
  implements TmuxGateway, TmuxPaneGateway, TmuxAgentPaneGateway
{
  constructor() {
    super(async (commands) => {
      for (const { args, action } of commands) {
        await assertTmuxOk(args, action);
      }
    });
  }

  async ensureServer(): Promise<void> {
    await assertTmuxOk(["start-server"], "tmux start-server");
  }

  async ensureSession(sessionName: string, cwd: string): Promise<void> {
    await serializeTmuxCreate(`session:${sessionName}`, async () => {
      const check = await runTmux(["has-session", "-t", sessionName]);
      if (check.exitCode !== 0) {
        await assertTmuxOk(
          [
            "new-session",
            "-d",
            "-s",
            sessionName,
            "-c",
            cwd,
            ";",
            "set-option",
            "-t",
            sessionName,
            "destroy-unattached",
            "off",
          ],
          `create tmux session ${sessionName}`,
        );
        await this.scrubLeakedGlobalEnv();
        return;
      }

      await assertTmuxOk(
        ["set-option", "-t", sessionName, "destroy-unattached", "off"],
        `set destroy-unattached off for ${sessionName}`,
      );
      await this.scrubLeakedGlobalEnv();
    });
  }

  /** Self-heal a tmux server that was already running with the launch project's
   *  `.env` keys in its global environment (e.g. a server started by an older
   *  webmux that predates the stripped-env spawn). Removing them from the global
   *  environment cleans every pane created afterwards, in existing and new
   *  sessions alike. Runs once the server is known to be up (`exit-empty` means a
   *  server only persists after a session exists). Tolerant: unsetting a key that
   *  is absent is a no-op.
   *
   *  Runs at most once per backend process: once the global env is scrubbed,
   *  stripped-env spawns keep it clean, so re-scrubbing on every session-ensure /
   *  reconciliation pass would be pure overhead (a tmux spawn per leaked key). */
  private async scrubLeakedGlobalEnv(): Promise<void> {
    if (globalEnvScrubbed) return;
    globalEnvScrubbed = true;
    for (const key of leakedProjectEnvKeys()) {
      await runTmux(["set-environment", "-gu", key]);
    }
  }

  async hasWindow(sessionName: string, windowName: string): Promise<boolean> {
    const result = await runTmux(["list-windows", "-t", sessionName, "-F", "#{window_name}"]);
    if (result.exitCode !== 0) return false;
    return result.stdout.split("\n").some((line) => line.trim() === windowName);
  }

  async killWindow(sessionName: string, windowName: string): Promise<void> {
    const result = await runTmux(["kill-window", "-t", buildExactWindowTarget(sessionName, windowName)]);
    if (result.exitCode !== 0 && !isIgnorableKillWindowError(result.stderr)) {
      throw new Error(`kill tmux window ${sessionName}:${windowName} failed: ${result.stderr}`);
    }
  }

  async renameWindow(sessionName: string, windowName: string, newName: string): Promise<void> {
    const result = await runTmux(["rename-window", "-t", buildExactWindowTarget(sessionName, windowName), newName]);
    if (result.exitCode !== 0 && !isIgnorableKillWindowError(result.stderr)) {
      throw new Error(`rename tmux window ${sessionName}:${windowName} failed: ${result.stderr}`);
    }
  }

  async listWindows(): Promise<TmuxWindowSummary[]> {
    const output = await assertTmuxOk(
      [
        "list-windows",
        "-a",
        "-F",
        `#{session_name}\t#{window_name}\t#{window_panes}\t#{${WM_WORKTREE_ID_OPTION}}\t#{${WM_WINDOW_ROLE_OPTION}}`,
      ],
      "list tmux windows",
    );
    return parseWindowSummaries(output);
  }

  async getPaneId(target: string): Promise<string> {
    return await assertTmuxOk(
      ["display-message", "-p", "-t", target, "#{pane_id}"],
      `resolve tmux pane id for ${target}`,
    );
  }

  async createParkedPane(opts: {
    sessionName: string;
    parkingWindow: string;
    cwd: string;
    command: string;
    worktreeId: string;
  }): Promise<string> {
    return await serializeTmuxCreate(
      `window:${buildExactWindowTarget(opts.sessionName, opts.parkingWindow)}`,
      async () => {
        if (!(await this.hasWindow(opts.sessionName, opts.parkingWindow))) {
          const paneId = await assertTmuxOk(
            [
              "new-window",
              "-d",
              "-P",
              "-F",
              "#{pane_id}",
              "-t",
              opts.sessionName,
              "-n",
              opts.parkingWindow,
              "-c",
              opts.cwd,
              opts.command,
            ],
            `create parking window ${opts.sessionName}:${opts.parkingWindow}`,
          );
          await this.setWindowOption(opts.sessionName, opts.parkingWindow, WM_WORKTREE_ID_OPTION, opts.worktreeId);
          await this.setWindowOption(opts.sessionName, opts.parkingWindow, WM_WINDOW_ROLE_OPTION, "parking");
          return paneId;
        }
        return await assertTmuxOk(
          [
            "split-window",
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "-t",
            `${opts.sessionName}:${opts.parkingWindow}`,
            "-c",
            opts.cwd,
            opts.command,
          ],
          `create parked pane in ${opts.sessionName}:${opts.parkingWindow}`,
        );
      },
    );
  }

  async swapPanes(source: string, destination: string): Promise<void> {
    await assertTmuxOk(["swap-pane", "-s", source, "-t", destination], `swap tmux panes ${source} <-> ${destination}`);
  }

  async killPane(target: string): Promise<void> {
    const result = await runTmux(["kill-pane", "-t", target]);
    if (
      result.exitCode !== 0 &&
      !result.stderr.includes("can't find pane") &&
      !isIgnorableKillWindowError(result.stderr)
    ) {
      throw new Error(`kill tmux pane ${target} failed: ${result.stderr}`);
    }
  }

  async listPanes(windowTarget: string): Promise<WindowPane[] | null> {
    const result = await runTmux(["list-panes", "-t", windowTarget, "-F", PANE_FORMAT]);
    if (result.exitCode !== 0) {
      if (isIgnorableKillWindowError(result.stderr)) return null;
      throw new Error(`list tmux panes of ${windowTarget} failed: ${result.stderr}`);
    }
    return parsePaneSummaries(result.stdout);
  }

  async splitIdlePane(opts: { target: string; split: PaneSplit; sizePct?: number; cwd: string }): Promise<string> {
    const args = [
      "split-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-t",
      opts.target,
      opts.split === "right" ? "-h" : "-v",
    ];
    if (opts.sizePct !== undefined) args.push("-l", `${opts.sizePct}%`);
    // `cat` waits on the terminal, printing nothing, until runPaneCommand replaces it.
    args.push("-c", opts.cwd, "cat");
    return await assertTmuxOk(args, `split tmux pane at ${opts.target}`);
  }

  async createIdleWindow(opts: {
    sessionName: string;
    windowName: string;
    worktreeId: string;
    cwd: string;
  }): Promise<string> {
    await this.ensureSession(opts.sessionName, opts.cwd);
    return await serializeTmuxCreate(
      `window:${buildExactWindowTarget(opts.sessionName, opts.windowName)}`,
      async () => {
        // `cat` waits on the terminal, printing nothing, until runPaneCommand replaces it.
        const paneId = await assertTmuxOk(
          [
            "new-window",
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "-t",
            opts.sessionName,
            "-n",
            opts.windowName,
            "-c",
            opts.cwd,
            "cat",
          ],
          `create tmux window ${opts.sessionName}:${opts.windowName}`,
        );
        for (const [option, value] of worktreeWindowOptions(opts.worktreeId)) {
          await this.setWindowOption(opts.sessionName, opts.windowName, option, value);
        }
        return paneId;
      },
    );
  }

  async splitLeftEdgePane(opts: { target: string; sizePct: number; cwd: string; command: string }): Promise<string> {
    return await assertTmuxOk(
      [
        "split-window",
        "-d",
        "-P",
        "-F",
        "#{pane_id}",
        "-t",
        opts.target,
        "-h",
        "-b",
        "-f",
        "-l",
        `${opts.sizePct}%`,
        "-c",
        opts.cwd,
        opts.command,
      ],
      `split an agent pane off ${opts.target}`,
    );
  }

  async runPaneCommand(
    paneId: string,
    opts: {
      cwd: string;
      command: string;
      options: Record<string, string>;
      windowOptions: Record<string, string>;
      exitBuffer: string;
    },
  ): Promise<void> {
    // Set before respawn-pane, so a command that exits at once still finds them. remain-on-exit keeps
    // the pane, its output and tmux's "Pane is dead (status N, …)" line until pane-died saves them.
    const commands = [
      ["set-option", "-p", "-t", paneId, "remain-on-exit", "on"],
      [
        "set-hook",
        "-p",
        "-t",
        paneId,
        "pane-died",
        `capture-pane -J -S - -b '${opts.exitBuffer}' -t ${paneId} ; kill-pane -t ${paneId}`,
      ],
      ...Object.entries(opts.options).map(([option, value]) => ["set-option", "-p", "-t", paneId, option, value]),
      ...Object.entries(opts.windowOptions).map(([option, value]) => ["set-option", "-w", "-t", paneId, option, value]),
      ["respawn-pane", "-k", "-t", paneId, "-c", opts.cwd, opts.command],
      ["clear-history", "-t", paneId],
    ];
    await assertTmuxOk(
      commands.flatMap((args, i) => [...(i === 0 ? [] : [";"]), ...args.map(escapeTrailingSemicolon)]),
      `start command in tmux pane ${paneId}`,
    );
  }

  async cancelExitCapture(paneId: string): Promise<void> {
    const result = await runTmux(["set-hook", "-p", "-u", "-t", paneId, "pane-died"]);
    // A pane already gone has nothing left to capture.
    if (result.exitCode !== 0 && !result.stderr.startsWith("no such pane")) {
      throw new Error(`unset pane-died hook of ${paneId} failed: ${result.stderr}`);
    }
  }

  async readWindowOption(windowTarget: string, option: string): Promise<string | null> {
    const value = await assertTmuxOk(
      ["show-options", "-w", "-q", "-v", "-t", windowTarget, option],
      `read tmux window option ${option} of ${windowTarget}`,
    );
    return value === "" ? null : value;
  }

  async listWindowIds(): Promise<string[]> {
    const output = await assertTmuxOk(["list-windows", "-a", "-F", "#{window_id}"], "list tmux window ids");
    return output.split("\n").filter(Boolean);
  }

  async listBufferNames(): Promise<string[]> {
    const output = await assertTmuxOk(["list-buffers", "-F", "#{buffer_name}"], "list tmux buffers");
    return output.split("\n").filter(Boolean);
  }

  async readBuffer(name: string): Promise<string | null> {
    const result = await runTmux(["show-buffer", "-b", name]);
    if (result.exitCode === 0) return result.stdout;
    if (result.stderr.startsWith("no buffer")) return null;
    throw new Error(`read tmux buffer ${name} failed: ${result.stderr}`);
  }

  async deleteBuffer(name: string): Promise<void> {
    const result = await runTmux(["delete-buffer", "-b", name]);
    if (result.exitCode !== 0 && !result.stderr.startsWith("unknown buffer")) {
      throw new Error(`delete tmux buffer ${name} failed: ${result.stderr}`);
    }
  }

  async resizePaneHeight(paneId: string, height: number): Promise<void> {
    await assertTmuxOk(["resize-pane", "-t", paneId, "-y", String(height)], `resize tmux pane ${paneId}`);
  }

  async capturePane(paneId: string, historyLines: number): Promise<string> {
    return await assertTmuxOk(
      ["capture-pane", "-p", "-J", "-S", `-${historyLines}`, "-t", paneId],
      `capture tmux pane ${paneId}`,
    );
  }

  async batch(build: (tmux: TmuxBatch) => void): Promise<void> {
    const commands: string[][] = [];
    build(
      new TmuxBatchCommands((queued) => {
        commands.push(...queued.map(({ args }) => args));
      }),
    );
    if (commands.length === 0) return;
    await assertTmuxOk(
      commands.flatMap((args, i) => (i === 0 ? args : [";", ...args])),
      "run tmux command batch",
    );
  }
}
