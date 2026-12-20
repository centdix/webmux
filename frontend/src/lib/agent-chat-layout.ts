import type { WorktreeInfo } from "./types";

/** What the main panel shows for the selected worktree. */
export type WorktreeMainView = "none" | "creating" | "acp-chat" | "closed" | "terminal";

/** A worktree in chat mode shows the ACP chat whether or not its tmux window exists. */
export function resolveWorktreeMainView(worktree: WorktreeInfo | undefined): WorktreeMainView {
  if (!worktree) return "none";
  if (worktree.creating) return "creating";
  if (worktree.agentMode === "chat") return "acp-chat";
  if (worktree.mux !== "✓") return "closed";
  return "terminal";
}

/** Whether the worktree's main tmux window exists, with panes to show next to the chat. */
export function hasTerminalWindow(worktree: WorktreeInfo): boolean {
  return worktree.mux === "✓" && worktree.paneCount > 0;
}

export interface PaneTab {
  index: number;
  label: string;
}

export function paneTabs(paneCount: number): PaneTab[] {
  return Array.from({ length: paneCount }, (_, index) => ({ index, label: String(index + 1) }));
}
