import type { PrEntry, WorktreeCreationPhase, WorktreeInfo } from "./types";
import { worktreeCreationPhaseLabel } from "./utils";
import { overflowStatusOf, rowShowsAgentStatus } from "./worktree-list";

/** The single state a sidebar row shows at a glance, most urgent first. */
export type Attention = "waiting" | "error" | "unread" | "working" | "creating" | "closed" | "idle";

export function attentionOf(worktree: WorktreeInfo, notified: ReadonlySet<string>): Attention {
  if (worktree.creating) return "creating";
  const overflow = overflowStatusOf(worktree, notified);
  if (overflow === "done-unread") return "unread";
  if (overflow) return overflow;
  if (!rowShowsAgentStatus(worktree)) return "closed";
  if (worktree.agent === "working") return "working";
  return "idle";
}

/** A row's name while it is being created: its current phase. */
export function creatingLabel(phase: WorktreeCreationPhase | null): string {
  return `${worktreeCreationPhaseLabel(phase)}…`;
}

export function attentionLabel(attention: Attention, worktree: WorktreeInfo): string {
  switch (attention) {
    case "waiting":
      return "Waiting for input";
    case "error":
      return "Agent error";
    case "unread":
      return "Finished, unread";
    case "working":
      return "Working";
    case "creating":
      return creatingLabel(worktree.creationPhase);
    case "closed":
      return "Closed";
    case "idle":
      return "Idle";
  }
}

/** What a worktree's PR asks of you, most urgent first. */
export type PrState = "open" | "draft" | "merged" | "closed";

/** A PR or a gh stack layer: `repo` is absent on a layer (always the project repo). */
export type PrMarkSubject = Pick<PrEntry, "number" | "state" | "isDraft"> & { repo?: string };

export function prStateOf(pr: Pick<PrEntry, "state" | "isDraft">): PrState {
  if (pr.state === "merged") return "merged";
  if (pr.state === "closed") return "closed";
  return pr.isDraft ? "draft" : "open";
}

export const PR_STATE_TEXT_CLASS: Record<PrState, string> = {
  open: "text-success",
  draft: "text-muted",
  merged: "text-merged",
  closed: "text-danger",
};

const PR_STATE_TEXT: Record<PrState, string> = { open: "Open", draft: "Draft", merged: "Merged", closed: "Closed" };

export function prStateLabel(pr: PrMarkSubject): string {
  return `#${pr.number}${pr.repo ? ` (${pr.repo})` : ""} · ${PR_STATE_TEXT[prStateOf(pr)]}`;
}

/** 0 for the PR of the worktree's own branch, 1 for others of the project's repo, 2 for other repos. */
function prDistance(worktree: WorktreeInfo, pr: PrEntry): number {
  if (pr.repo !== "") return 2;
  return pr.branch === worktree.branch ? 0 : 1;
}

/** A worktree's PRs, its own branch's first. */
export function sortedPrs(worktree: WorktreeInfo): PrEntry[] {
  return worktree.prs.toSorted((a, b) => prDistance(worktree, a) - prDistance(worktree, b));
}

/** The PR a row shows: its own branch's, else another, the open one first. */
export function rowPr(worktree: WorktreeInfo): PrEntry | null {
  const prs = sortedPrs(worktree);
  const own = prs.filter((pr) => prDistance(worktree, pr) === 0);
  const candidates = own.length > 0 ? own : prs;
  return candidates.find((pr) => pr.state === "open") ?? candidates[0] ?? null;
}
