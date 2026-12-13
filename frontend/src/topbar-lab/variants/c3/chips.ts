import type { LinkedRepoInfo, PrEntry } from "../../../lib/types";
import type { IconName } from "../../Icon.svelte";
import type { Tone } from "../tabs/surfaces";

export interface PrChip {
  pr: PrEntry;
  ref: string;
  icon: IconName;
  tone: Tone;
  word: string;
  /** Mobile word. */
  short: string;
  pulse: boolean;
  /** CI needs a look (failed or running). */
  ciButton: "failed" | "pending" | null;
  rank: number;
}

export function prChip(pr: PrEntry): PrChip {
  const ref = pr.repo ? `${pr.repo}#${pr.number}` : `#${pr.number}`;
  const icon: IconName = pr.state === "merged" ? "pr-merged" : pr.isDraft ? "pr-draft" : "pr";
  const base = { pr, ref, icon, pulse: false, ciButton: null };
  if (pr.state === "merged") return { ...base, tone: "merged", word: "Merged", short: "Merged", rank: 7 };
  if (pr.state === "closed") return { ...base, tone: "muted", word: "Closed", short: "Closed", rank: 8 };
  const ci = pr.ciStatus === "failed" ? "failed" : pr.ciStatus === "pending" ? "pending" : null;
  if (ci === "failed") return { ...base, ciButton: ci, tone: "danger", word: "CI failed", short: "CI ✕", rank: 0 };
  if (pr.reviewDecision === "changes_requested")
    return { ...base, ciButton: ci, tone: "warning", word: "Changes requested", short: "Changes", rank: 1 };
  if (ci === "pending")
    return { ...base, ciButton: ci, tone: "muted", word: "Checks running", short: "CI…", pulse: true, rank: 3 };
  if (pr.isDraft) return { ...base, tone: "muted", word: "Draft", short: "Draft", rank: 5 };
  if (pr.reviewDecision === "approved")
    return { ...base, tone: "success", word: "Approved", short: "Approved", rank: 2 };
  return { ...base, tone: "accent", word: "In review", short: "Review", rank: 4 };
}

/** Main-repo PRs first, then linked repos; most urgent first within each. */
export function prChips(prs: PrEntry[], linkedRepos: LinkedRepoInfo[]): PrChip[] {
  const linked = new Set(linkedRepos.map((r) => r.alias));
  return prs
    .map(prChip)
    .sort((a, b) => Number(linked.has(a.pr.repo)) - Number(linked.has(b.pr.repo)) || a.rank - b.rank);
}
