import type {
  CreateWorktreePaneRequest,
  RemoveWorktreePaneResponse,
  WorktreePane,
  WorktreePaneListResponse,
  WorktreePaneOutput,
} from "@webmux/api-contract";
import { hostSandboxUser } from "../adapters/docker";
import {
  isTmuxNoSpaceError,
  paneCommandWindowOption,
  WM_PANE_CMD_OPTION,
  WM_PANE_ID_OPTION,
  type TmuxPaneGateway,
} from "../adapters/tmux";
import type { RuntimeKind } from "../domain/config";
import { isValidPortLabel } from "../domain/port-registrations";
import {
  deadPaneExitStatus,
  decideAddPane,
  exitedBuffersToDrop,
  exitedPaneBufferName,
  exitedPanesOf,
  findPaneAnchor,
  isProfilePane,
  lastOutputLines,
  paneCommandLabel,
  planEvenColumnHeights,
  planPanePlacement,
  reservedPaneLabels,
  type ExitedPane,
  type LabelledPane,
  type PanePlacement,
  type WindowPane,
} from "../domain/worktree-panes";
import { createKeyedSerializer } from "../lib/async";
import { log } from "../lib/log";
import { buildDockerPaneCommand, buildManagedPaneCommand } from "./agent-service";

export const DEFAULT_PANE_OUTPUT_LINES = 50;
/** How long `add` waits before checking that the command did not exit right away. */
const STARTUP_CHECK_MS = 1000;

/** The worktree a `webmux pane` call targets. */
export interface PaneWorktree {
  worktreeId: string;
  branch: string;
  path: string;
  /** The worktree's tmux window: in terminal mode it exists only while the worktree is open; in chat mode
   *  only while it holds a pane (D7), so `add` creates it. */
  sessionName: string;
  windowName: string;
  windowTarget: string;
  runtime: RuntimeKind;
  /** Pane ids of the worktree's profile layout, and which one is the agent; null in chat mode, which has
   *  no agent pane. */
  profilePaneIds: string[];
  agentPaneId: string | null;
}

export interface WorktreePaneServiceDeps {
  tmux: TmuxPaneGateway;
  runtimeEnvPath(worktreePath: string): Promise<string>;
  /** The running sandbox container of a docker worktree, null when none runs. */
  findContainer(branch: string): Promise<string | null>;
  /** Resolves false when processes of the group survived SIGKILL. */
  terminateProcessGroup(pgid: number): Promise<boolean>;
  sleep(ms: number): Promise<void>;
}

export type PaneResult<T> = { ok: true; data: T } | { ok: false; error: string; status: number };

const fail = (error: string, status: number): { ok: false; error: string; status: number } => ({
  ok: false,
  error,
  status,
});

/** add, then rm, of one label must not interleave, nor two adds picking the same column slot. */
const serializePaneChanges = createKeyedSerializer();

/** The window's panes, its id and the anchor new panes open next to. In chat mode a missing window is an
 *  empty one (anchor and windowId null): `add` creates it. In terminal mode it means the worktree is closed: 409. */
async function readWindowPanes(
  deps: WorktreePaneServiceDeps,
  worktree: PaneWorktree,
): Promise<
  PaneResult<{ windowTarget: string; windowId: string | null; panes: WindowPane[]; anchor: WindowPane | undefined }>
> {
  const { windowTarget } = worktree;
  const panes = await deps.tmux.listPanes(windowTarget);
  const anchor = panes ? findPaneAnchor(panes, worktree.agentPaneId) : undefined;
  if (worktree.agentPaneId !== null && (!panes || !anchor)) {
    return fail(
      `Worktree ${worktree.branch} has no open tmux window; open it with: webmux open --no-focus ${worktree.branch}`,
      409,
    );
  }
  return { ok: true, data: { windowTarget, windowId: anchor?.windowId ?? null, panes: panes ?? [], anchor } };
}

function toPaneView(pane: LabelledPane): WorktreePane {
  return {
    label: pane.label,
    paneId: pane.paneId,
    source: isProfilePane(pane) ? "profile" : "command",
    running: !pane.dead,
    exitCode: pane.dead ? pane.exitStatus : null,
    command: pane.command,
  };
}

function findLabelledPane(panes: WindowPane[], label: string): LabelledPane | undefined {
  return panes.find((pane): pane is LabelledPane => pane.label === label);
}

async function readPaneOutput(
  deps: WorktreePaneServiceDeps,
  pane: LabelledPane,
  lines: number,
): Promise<WorktreePaneOutput> {
  const captured = await deps.tmux.capturePane(pane.paneId, lines);
  return { ...toPaneView(pane), lines: lastOutputLines(captured, pane.dead, lines) };
}

/** The view of a pane that closed once its command exited, and its saved output; null when that output is gone. */
async function readExitedPane(
  deps: WorktreePaneServiceDeps,
  windowTarget: string,
  exited: ExitedPane,
): Promise<{ pane: WorktreePane; captured: string } | null> {
  const [captured, command] = await Promise.all([
    deps.tmux.readBuffer(exited.buffer),
    deps.tmux.readWindowOption(windowTarget, paneCommandWindowOption(exited.label)),
  ]);
  if (captured === null) return null;
  return {
    pane: {
      label: exited.label,
      paneId: exited.paneId,
      source: "command",
      running: false,
      exitCode: deadPaneExitStatus(captured),
      command,
    },
    captured,
  };
}

/** The panes of window `windowId` that closed once their command exited; none without a window. */
async function listExitedPanes(
  deps: WorktreePaneServiceDeps,
  windowId: string | null,
  panes: WindowPane[],
): Promise<ExitedPane[]> {
  return windowId === null ? [] : exitedPanesOf(await deps.tmux.listBufferNames(), windowId, panes);
}

/** Drop the saved output of `label`'s earlier runs in the window, and of every window that closed. */
async function dropExitedOutputs(deps: WorktreePaneServiceDeps, windowId: string, label: string): Promise<void> {
  const [bufferNames, windowIds] = await Promise.all([deps.tmux.listBufferNames(), deps.tmux.listWindowIds()]);
  for (const buffer of exitedBuffersToDrop(bufferNames, new Set(windowIds), windowId, label)) {
    await deps.tmux.deleteBuffer(buffer);
  }
}

async function buildPaneCommand(
  deps: WorktreePaneServiceDeps,
  worktree: PaneWorktree,
  command: string,
): Promise<PaneResult<string>> {
  const runtimeEnvPath = await deps.runtimeEnvPath(worktree.path);
  if (worktree.runtime === "host") return { ok: true, data: buildManagedPaneCommand(runtimeEnvPath, command) };
  const container = await deps.findContainer(worktree.branch);
  if (!container) {
    return fail(
      `The sandbox container of ${worktree.branch} is not running; reopen it with: webmux open --no-focus ${worktree.branch}`,
      409,
    );
  }
  return {
    ok: true,
    data: buildDockerPaneCommand(container, worktree.path, runtimeEnvPath, hostSandboxUser(), command),
  };
}

export async function listWorktreePanes(
  deps: WorktreePaneServiceDeps,
  worktree: PaneWorktree,
): Promise<PaneResult<WorktreePaneListResponse>> {
  const window = await readWindowPanes(deps, worktree);
  if (!window.ok) return window;
  const { windowTarget, windowId, panes } = window.data;
  const exited = await Promise.all(
    (await listExitedPanes(deps, windowId, panes)).map((entry) => readExitedPane(deps, windowTarget, entry)),
  );
  return {
    ok: true,
    data: {
      panes: [
        ...panes.filter((pane): pane is LabelledPane => pane.label !== null).map(toPaneView),
        ...exited.flatMap((entry) => (entry ? [entry.pane] : [])),
      ],
    },
  };
}

export async function readWorktreePane(
  deps: WorktreePaneServiceDeps,
  worktree: PaneWorktree,
  label: string,
  lines: number,
): Promise<PaneResult<WorktreePaneOutput>> {
  const window = await readWindowPanes(deps, worktree);
  if (!window.ok) return window;
  const { windowTarget, windowId, panes } = window.data;
  const pane = findLabelledPane(panes, label);
  if (pane) return { ok: true, data: await readPaneOutput(deps, pane, lines) };
  const exited = (await listExitedPanes(deps, windowId, panes)).find((entry) => entry.label === label);
  const saved = exited ? await readExitedPane(deps, windowTarget, exited) : null;
  if (!saved) return fail(`No pane labelled "${label}" in ${worktree.branch}`, 404);
  return { ok: true, data: { ...saved.pane, lines: lastOutputLines(saved.captured, true, lines) } };
}

/** Start `command` as the process of a pane labelled `label`, replacing the output a pane of that
 *  label left when its command exited. The pane closes once the command exits, saving its output
 *  for `read` and `ls`. The result says whether the command was still running a moment later. */
export async function addWorktreePane(
  deps: WorktreePaneServiceDeps,
  worktree: PaneWorktree,
  { label, command }: CreateWorktreePaneRequest,
): Promise<PaneResult<WorktreePaneOutput>> {
  if (!isValidPortLabel(label)) return fail(`Invalid pane label: ${label}`, 400);

  const started = await serializePaneChanges(worktree.path, async (): Promise<PaneResult<string>> => {
    const window = await readWindowPanes(deps, worktree);
    if (!window.ok) return window;
    const { windowTarget, panes, anchor } = window.data;
    let { windowId } = window.data;
    const decision = decideAddPane(panes, label, reservedPaneLabels(panes, worktree.profilePaneIds));
    if (decision.kind === "reserved")
      return fail(`"${label}" is a pane of the worktree's profile; pick another label`, 409);
    if (decision.kind === "running") {
      return fail(`Pane "${label}" is already running; rm it first: webmux pane rm ${label}`, 409);
    }
    const paneCommand = await buildPaneCommand(deps, worktree, command);
    if (!paneCommand.ok) return paneCommand;

    let paneId: string;
    let placement: PanePlacement | null = null;
    if (decision.kind === "replace") {
      paneId = decision.pane.paneId;
    } else if (!anchor) {
      // A chat-mode worktree with no pane yet: its window is created with this one (D7).
      paneId = await deps.tmux.createIdleWindow({
        sessionName: worktree.sessionName,
        windowName: worktree.windowName,
        worktreeId: worktree.worktreeId,
        cwd: worktree.path,
      });
      windowId = (await deps.tmux.listPanes(windowTarget))?.find((pane) => pane.paneId === paneId)?.windowId ?? null;
    } else {
      const planned = planPanePlacement(panes, anchor);
      if (!planned.ok) return fail(planned.error, 409);
      placement = planned.data;
      try {
        paneId = await deps.tmux.splitIdlePane({ ...placement, cwd: worktree.path });
      } catch (err) {
        if (err instanceof Error && isTmuxNoSpaceError(err.message)) {
          return fail(
            `Not enough room for a new pane in ${worktree.branch}'s tmux window; enlarge it or rm a pane`,
            409,
          );
        }
        throw err;
      }
    }
    try {
      if (windowId === null) throw new Error(`No tmux window holds pane ${paneId} of ${worktree.branch}`);
      await dropExitedOutputs(deps, windowId, label);
      await deps.tmux.runPaneCommand(paneId, {
        cwd: worktree.path,
        command: paneCommand.data,
        options: { [WM_PANE_ID_OPTION]: label, [WM_PANE_CMD_OPTION]: paneCommandLabel(command) },
        windowOptions: { [paneCommandWindowOption(label)]: paneCommandLabel(command) },
        exitBuffer: exitedPaneBufferName(windowId, paneId, label),
      });
    } catch (err) {
      if (decision.kind === "create") await deps.tmux.killPane(paneId);
      throw err;
    }
    if (placement?.split === "bottom") {
      const column = (await deps.tmux.listPanes(windowTarget)) ?? [];
      for (const { paneId: id, height } of planEvenColumnHeights(column)) await deps.tmux.resizePaneHeight(id, height);
    }
    log.info(`[pane] ${decision.kind} label=${label} paneId=${paneId} branch=${worktree.branch}`);
    return { ok: true, data: paneId };
  });
  if (!started.ok) return started;

  await deps.sleep(STARTUP_CHECK_MS);
  return await readWorktreePane(deps, worktree, label, DEFAULT_PANE_OUTPUT_LINES);
}

/** Stop the process group of a pane `add` started, unless its command already exited, then close
 *  the pane and drop its saved output. */
export async function removeWorktreePane(
  deps: WorktreePaneServiceDeps,
  worktree: PaneWorktree,
  label: string,
): Promise<PaneResult<RemoveWorktreePaneResponse>> {
  return await serializePaneChanges(worktree.path, async () => {
    const window = await readWindowPanes(deps, worktree);
    if (!window.ok) return window;
    const { windowId, panes } = window.data;
    if (reservedPaneLabels(panes, worktree.profilePaneIds).has(label)) {
      return fail(
        `"${label}" is a pane of the worktree's profile; only panes started by webmux pane add can be removed`,
        409,
      );
    }
    const pane = findLabelledPane(panes, label);
    const exited = (await listExitedPanes(deps, windowId, panes)).find((entry) => entry.label === label);
    if (!pane && !exited) return fail(`No pane labelled "${label}" in ${worktree.branch}`, 404);

    let stopped = true;
    if (pane) {
      // Stopping the process would otherwise save its output, after the drop below.
      await deps.tmux.cancelExitCapture(pane.paneId);
      // A dead pane's pid may since have been reused by an unrelated process group.
      stopped = pane.dead ? true : await deps.terminateProcessGroup(pane.pid);
      // The last pane takes the window with it, as chat mode wants (D7); terminal mode always keeps the agent's.
      await deps.tmux.killPane(pane.paneId);
    }
    // Also drops the output of a pane that exited after the listing above.
    if (windowId !== null) await dropExitedOutputs(deps, windowId, label);
    log.info(`[pane] rm label=${label} paneId=${pane?.paneId ?? exited?.paneId} processesLeft=${!stopped}`);
    return { ok: true, data: { removed: label, processesLeft: !stopped } };
  });
}
