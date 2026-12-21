/** What an issue brings to the worktree created from it. */
export interface IssueSeed {
  /** `github-integration` when `branch` is a linked PR's, so it already exists. */
  source: "github-integration" | "none";
  branch: string | null;
  conversationMarkdown: string;
}

export type BuildSeedResult<T extends IssueSeed = IssueSeed> =
  { ok: true; data: T } | { ok: false; error: string; status: number };

/** Branch and mode a create from an issue resolves to. An explicit branch/mode always wins; a seed that found a
 *  linked PR switches an unset mode to "existing" (the branch already exists, don't fresh-create it). */
export function resolveSeedTarget(
  request: { branch?: string; mode?: "new" | "existing" },
  seed: Pick<IssueSeed, "branch" | "source">,
): { branch: string | undefined; mode: "new" | "existing" | undefined } {
  const branch = request.branch ?? seed.branch ?? undefined;
  const mode = !request.mode && branch && seed.source !== "none" ? "existing" : request.mode;
  return { branch, mode };
}

/** Applies an issue's seed to a create request: resolves branch/mode and prefixes the prompt with the issue
 *  header (separated by a rule when the caller also gave a prompt). */
export function applyIssueSeed(
  request: { branch?: string; mode?: "new" | "existing"; prompt?: string },
  seed: IssueSeed,
): { branch: string | undefined; mode: "new" | "existing" | undefined; prompt: string } {
  const { branch, mode } = resolveSeedTarget(request, seed);
  const prompt = request.prompt
    ? `${seed.conversationMarkdown}\n\n---\n\n${request.prompt}`
    : seed.conversationMarkdown;
  return { branch, mode, prompt };
}
