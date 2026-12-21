import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { quoteShell } from "../agents/shared";
import type { PaneTemplate, PaneKind } from "../domain/config";
import type { TmuxGateway } from "../adapters/tmux";
import { createKeyedSerializer } from "../lib/async";
import {
  buildExactWindowTarget,
  buildProjectSessionName,
  buildWorktreeWindowName,
  WM_PANE_ID_OPTION,
  worktreeWindowOptions,
} from "../adapters/tmux";

export interface PaneCommandSet {
  agent: string;
  shell: string;
}

export interface SessionLayoutContext {
  repoRoot: string;
  worktreePath: string;
  paneCommands: PaneCommandSet;
}

export interface PlannedPane {
  id: string;
  index: number;
  kind: PaneKind;
  cwd: string;
  startupCommand?: string;
  focus: boolean;
  split?: "right" | "bottom";
  sizePct?: number;
}

export interface SessionLayoutPlan {
  sessionName: string;
  windowName: string;
  worktreeId: string;
  shellCommand: string;
  panes: PlannedPane[];
  focusPaneIndex: number;
}

function resolvePaneCwd(template: PaneTemplate, ctx: SessionLayoutContext): string {
  return template.cwd === "repo" ? ctx.repoRoot : ctx.worktreePath;
}

function buildCommandPaneStartupCommand(template: PaneTemplate, ctx: SessionLayoutContext): string {
  if (!template.command) {
    throw new Error(`Pane "${template.id}" is kind=command but has no command`);
  }
  if (!template.workingDir) {
    return template.command;
  }

  const workingDir = resolve(resolvePaneCwd(template, ctx), template.workingDir);
  return `cd -- ${quoteShell(workingDir)} && ${template.command}`;
}

function resolvePaneStartupCommand(template: PaneTemplate, ctx: SessionLayoutContext): string | undefined {
  switch (template.kind) {
    case "agent":
      return ctx.paneCommands.agent;
    case "shell":
      return undefined;
    case "command":
      return buildCommandPaneStartupCommand(template, ctx);
  }
}

export function planSessionLayout(
  projectRoot: string,
  branch: string,
  worktreeId: string,
  templates: PaneTemplate[],
  ctx: SessionLayoutContext,
): SessionLayoutPlan {
  if (templates.length === 0) {
    throw new Error("At least one pane template is required");
  }

  const panes = templates.map((template, index) => {
    const startupCommand = resolvePaneStartupCommand(template, ctx);
    return {
      id: template.id,
      index,
      kind: template.kind,
      cwd: resolvePaneCwd(template, ctx),
      ...(startupCommand ? { startupCommand } : {}),
      focus: template.focus === true,
      ...(index > 0
        ? {
            split: template.split ?? "right",
            ...(template.sizePct !== undefined ? { sizePct: template.sizePct } : {}),
          }
        : {}),
    };
  });

  const focusPaneIndex = panes.find((pane) => pane.focus)?.index ?? 0;

  return {
    sessionName: buildProjectSessionName(projectRoot),
    windowName: buildWorktreeWindowName(branch),
    worktreeId,
    shellCommand: ctx.paneCommands.shell,
    panes,
    focusPaneIndex,
  };
}

export async function isWorktreeOpen(tmux: TmuxGateway, projectRoot: string, branch: string): Promise<boolean> {
  const sessionName = buildProjectSessionName(projectRoot);
  const windowName = buildWorktreeWindowName(branch);
  return await tmux.hasWindow(sessionName, windowName);
}

/** has-window → kill → create must not interleave for one window: two opens of the same worktree
 *  would both see it missing and create it twice. */
const serializeLayout = createKeyedSerializer();

export async function ensureSessionLayout(
  tmux: TmuxGateway,
  plan: SessionLayoutPlan,
  webmuxDir?: string,
): Promise<void> {
  await serializeLayout(buildExactWindowTarget(plan.sessionName, plan.windowName), async () => {
    const launchFiles: string[] = [];
    const panes: PlannedPane[] = [];
    try {
      for (const pane of plan.panes) {
        const command = pane.startupCommand;
        // Leave room for the other arguments in tmux's ~16 KiB command message.
        if (!webmuxDir || pane.kind !== "agent" || !command || Buffer.byteLength(command) < 8_192) {
          panes.push(pane);
          continue;
        }
        const path = join(webmuxDir, `agent-launch-${randomUUID()}.sh`);
        const quotedPath = quoteShell(path);
        launchFiles.push(path);
        // The shell has opened the file by the time it unlinks it; the agent still gets its normal prompt argument.
        await writeFile(path, `rm -f -- ${quotedPath}\n${command}\n`, { flag: "wx", mode: 0o600 });
        panes.push({ ...pane, startupCommand: `. ${quotedPath}` });
      }
      await buildSessionLayout(tmux, { ...plan, panes });
    } catch (error) {
      await Promise.allSettled(launchFiles.map((path) => rm(path, { force: true })));
      throw error;
    }
  });
}

async function buildSessionLayout(tmux: TmuxGateway, plan: SessionLayoutPlan): Promise<void> {
  const rootPane = plan.panes[0];
  await tmux.ensureServer();
  await tmux.ensureSession(plan.sessionName, rootPane.cwd);

  if (await tmux.hasWindow(plan.sessionName, plan.windowName)) {
    await tmux.killWindow(plan.sessionName, plan.windowName);
  }

  await tmux.batch((batch) => {
    batch.createWindow({
      sessionName: plan.sessionName,
      windowName: plan.windowName,
      cwd: rootPane.cwd,
      command: plan.shellCommand,
    });
    for (const [option, value] of worktreeWindowOptions(plan.worktreeId)) {
      batch.setWindowOption(plan.sessionName, plan.windowName, option, value);
    }

    for (const pane of plan.panes.slice(1)) {
      const target = `${plan.sessionName}:${plan.windowName}.${pane.index - 1}`;
      batch.splitWindow({
        target,
        split: pane.split ?? "right",
        sizePct: pane.sizePct,
        cwd: pane.cwd,
        command: plan.shellCommand,
      });
    }

    // Label every pane before anything can renumber it: indexes are only trustworthy here, while the
    // layout is exactly as planned. From now on panes are addressed through this label.
    for (const pane of plan.panes) {
      batch.setPaneOption(`${plan.sessionName}:${plan.windowName}.${pane.index}`, WM_PANE_ID_OPTION, pane.id);
    }

    for (const pane of plan.panes) {
      if (!pane.startupCommand) continue;
      batch.runCommand(`${plan.sessionName}:${plan.windowName}.${pane.index}`, pane.startupCommand);
    }

    batch.selectPane(`${plan.sessionName}:${plan.windowName}.${plan.focusPaneIndex}`);
  });
}
