import { join } from "node:path";
import { resolveGitCommonDir } from "../adapters/fs";
import type { PrEntry, PrStack, PrStackLayer } from "../domain/model";
import { isRecord } from "../lib/type-guards";

/** One branch of a stack as gh-stack records it; `pr` is null until it is submitted. */
export interface GhStackBranch {
  branch: string;
  pr: { number: number; url: string } | null;
}

/** A stack from gh-stack's local state, branches from the trunk up. */
export interface GhStack {
  number: number;
  branches: GhStackBranch[];
}

function parseBranch(raw: unknown): GhStackBranch | null {
  if (!isRecord(raw) || typeof raw.branch !== "string") return null;
  const pr = raw.pullRequest;
  if (isRecord(pr) && typeof pr.number === "number" && typeof pr.url === "string") {
    return { branch: raw.branch, pr: { number: pr.number, url: pr.url } };
  }
  return { branch: raw.branch, pr: null };
}

/** Parse the JSON gh-stack keeps in `<git common dir>/gh-stack`. Anything malformed is skipped. */
export function parseGhStackFile(raw: unknown): GhStack[] {
  if (!isRecord(raw) || !Array.isArray(raw.stacks)) return [];
  const stacks: GhStack[] = [];
  for (const stack of raw.stacks) {
    if (!isRecord(stack) || typeof stack.number !== "number" || !Array.isArray(stack.branches)) continue;
    const branches = stack.branches.map(parseBranch).filter((b): b is GhStackBranch => b !== null);
    stacks.push({ number: stack.number, branches });
  }
  return stacks;
}

export function findStackForBranch(stacks: GhStack[], branch: string): GhStack | null {
  return stacks.find((stack) => stack.branches.some((b) => b.branch === branch)) ?? null;
}

/** State of a stack PR that is not in the open-PR list. */
export type StackPrStatus = Pick<PrEntry, "state" | "isDraft">;

/**
 * The stack to show on a PR: one layer per submitted branch, taking state, CI and
 * review from the open PR list and, for PRs no longer open, from `statuses`
 * (keyed by PR number). Null when fewer than two branches have a PR.
 */
export function buildPrStack(
  stack: GhStack,
  openPrs: ReadonlyMap<string, PrEntry>,
  statuses: ReadonlyMap<number, StackPrStatus>,
): PrStack | null {
  const layers: PrStackLayer[] = [];
  for (const { branch, pr } of stack.branches) {
    if (!pr) continue;
    const open = openPrs.get(branch);
    if (open && open.number === pr.number) {
      layers.push({
        branch,
        number: open.number,
        url: open.url,
        state: open.state,
        isDraft: open.isDraft,
        reviewDecision: open.reviewDecision,
        ciStatus: open.ciStatus,
      });
      continue;
    }
    const status = statuses.get(pr.number);
    layers.push({
      branch,
      number: pr.number,
      url: pr.url,
      state: status?.state ?? "open",
      isDraft: status?.isDraft ?? false,
      reviewDecision: "none",
      ciStatus: "none",
    });
  }
  return layers.length >= 2 ? { number: stack.number, layers } : null;
}

/** Stack PRs of `stacks` that `openPrs` does not list, so their state must be fetched. */
export function unlistedStackPrs(
  stacks: GhStack[],
  openPrs: ReadonlyMap<string, PrEntry>,
): Array<{ number: number; url: string }> {
  const prs = new Map<number, { number: number; url: string }>();
  for (const stack of stacks) {
    for (const { branch, pr } of stack.branches) {
      if (pr && openPrs.get(branch)?.number !== pr.number) prs.set(pr.number, pr);
    }
  }
  return [...prs.values()];
}

/** Read gh-stack's stacks for the repository of `gitDir`; empty when gh-stack has none. */
export async function readGhStacks(gitDir: string): Promise<GhStack[]> {
  try {
    const commonDir = await resolveGitCommonDir(gitDir);
    return parseGhStackFile(await Bun.file(join(commonDir, "gh-stack")).json());
  } catch {
    return [];
  }
}
