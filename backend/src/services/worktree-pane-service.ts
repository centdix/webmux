import type {
  CreateWorktreePaneRequest,
  RemoveWorktreePaneResponse,
  WorktreePane,
  WorktreePaneListResponse,
  WorktreePaneOutput,
} from "@webmux/api-contract";
import { hostSandboxUser } from "../adapters/docker";
import { isTmuxNoSpaceError, WM_PANE_CMD_OPTION, WM_PANE_ID_OPTION, type TmuxPaneGateway } from "../adapters/tmux";
import type { RuntimeKind } from "../domain/config";
import { isValidPortLabel } from "../domain/port-registrations";
import {
  decideAddPane,
  findPaneAnchor,
  isProfilePane,
  lastOutputLines,
  paneCommandLabel,
  planEvenColumnHeights,
  planPanePlacement,
  reservedPaneLabels,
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

/** The window's panes and the anchor new panes open next to. In chat mode a missing window is an empty one
 *  (anchor undefined): `add` creates it. In terminal mode it means the worktree is closed: 409. */
async function readWindowPanes(
  deps: WorktreePaneServiceDeps,
  worktree: PaneWorktree,
): Promise<PaneResult<{ windowTarget: string; panes: WindowPane[]; anchor: WindowPane | undefined }>> {
  const { windowTarget } = worktree;
  const panes = await deps.tmux.listPanes(windowTarget);
  const anchor = panes ? findPaneAnchor(panes, worktree.agentPaneId) : undefined;
  if (worktree.agentPaneId !== null && (!panes || !anchor)) {
    return fail(
      `Worktree ${worktree.branch} has no open tmux window; open it with: webmux open --no-focus ${worktree.branch}`,
      409,
    );
  }
  return { ok: true, data: { windowTarget, panes: panes ?? [], anchor } };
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
  const { panes } = window.data;
  return {
    ok: true,
    data: {
      panes: panes.filter((pane): pane is LabelledPane => pane.label !== null).map(toPaneView),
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
  const { panes } = window.data;
  const pane = findLabelledPane(panes, label);
  if (!pane) return fail(`No pane labelled "${label}" in ${worktree.branch}`, 404);
  return { ok: true, data: await readPaneOutput(deps, pane, lines) };
}

/** Start `command` as the process of a pane labelled `label`, replacing a pane of that label whose
 *  command exited. The result says whether the command was still running a moment later. */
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
      await deps.tmux.runPaneCommand(paneId, {
        cwd: worktree.path,
        command: paneCommand.data,
        options: { [WM_PANE_ID_OPTION]: label, [WM_PANE_CMD_OPTION]: paneCommandLabel(command) },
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

/** Stop the process group of a pane `add` started, unless its command already exited, then close the pane. */
export async function removeWorktreePane(
  deps: WorktreePaneServiceDeps,
  worktree: PaneWorktree,
  label: string,
): Promise<PaneResult<RemoveWorktreePaneResponse>> {
  return await serializePaneChanges(worktree.path, async () => {
    const window = await readWindowPanes(deps, worktree);
    if (!window.ok) return window;
    const { panes } = window.data;
    if (reservedPaneLabels(panes, worktree.profilePaneIds).has(label)) {
      return fail(
        `"${label}" is a pane of the worktree's profile; only panes started by webmux pane add can be removed`,
        409,
      );
    }
    const pane = findLabelledPane(panes, label);
    if (!pane) return fail(`No pane labelled "${label}" in ${worktree.branch}`, 404);

    // A dead pane's pid may since have been reused by an unrelated process group.
    const stopped = pane.dead ? true : await deps.terminateProcessGroup(pane.pid);
    // The last pane takes the window with it, as chat mode wants (D7); terminal mode always keeps the agent's.
    await deps.tmux.killPane(pane.paneId);
    log.info(`[pane] rm label=${label} paneId=${pane.paneId} processesLeft=${!stopped}`);
    return { ok: true, data: { removed: label, processesLeft: !stopped } };
  });
}
