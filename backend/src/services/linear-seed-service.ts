import {
  fetchIssueWithAttachments,
  findLinkedGitHubPr,
  type LinearIssueWithAttachments,
} from "./linear-service";

// ── Types ──────────────────────────────────────────────────────────────────

export interface SeedFromLinearInput {
  issueId: string;
}

export interface SeedFromLinearDependencies {
  fetchIssueWithAttachments: typeof fetchIssueWithAttachments;
}

/** Production-default deps for `buildSeedFromLinear`. Use this in every
 *  call site that doesn't need to stub the Linear side; tests should
 *  pass their own deps object instead. */
export const defaultSeedFromLinearDeps: SeedFromLinearDependencies = {
  fetchIssueWithAttachments,
};

export interface LinearSeedResult {
  source: "github-integration" | "none";
  branch: string | null;
  conversationMarkdown: string;
}

/** Branch and mode a `fromLinear` create resolves to. An explicit branch/mode always wins; a seed that found a
 *  linked PR switches an unset mode to "existing" (the branch already exists, don't fresh-create it). */
export function resolveFromLinearTarget(
  request: { branch?: string; mode?: "new" | "existing" },
  seed: Pick<LinearSeedResult, "branch" | "source">,
): { branch: string | undefined; mode: "new" | "existing" | undefined } {
  const branch = request.branch ?? seed.branch ?? undefined;
  const mode = !request.mode && branch && seed.source !== "none" ? "existing" : request.mode;
  return { branch, mode };
}

/** Applies a `fromLinear` seed to a create request: resolves branch/mode and prefixes the prompt with the issue
 *  header (separated by a rule when the caller also gave a prompt). */
export function applyFromLinearSeed(
  request: { branch?: string; mode?: "new" | "existing"; prompt?: string },
  seed: LinearSeedResult,
): { branch: string | undefined; mode: "new" | "existing" | undefined; prompt: string } {
  const { branch, mode } = resolveFromLinearTarget(request, seed);
  const prompt = request.prompt
    ? `${seed.conversationMarkdown}\n\n---\n\n${request.prompt}`
    : seed.conversationMarkdown;
  return { branch, mode, prompt };
}

export type BuildSeedResult =
  | { ok: true; data: LinearSeedResult }
  | { ok: false; error: string; status: number };

// ── Pure helpers ───────────────────────────────────────────────────────────

function escapeFence(text: string): string {
  // Defensive: an issue description could contain ``` which would close a
  // fenced block. Replace inner triple-backticks with a zero-width separator
  // so the rendered markdown stays a single block.
  return text.replace(/```/g, "``​`");
}

function buildIssueHeader(issue: LinearIssueWithAttachments): string {
  const lines: string[] = [];
  lines.push(`This worktree is for Linear issue **${issue.identifier}** — ${issue.url}`);
  lines.push("");
  lines.push(`When opening a PR, reference \`Fixes ${issue.identifier}\` in the title or body so Linear links it back automatically (Linear also auto-links PRs on the branch \`${issue.branchName}\`).`);
  lines.push("");
  lines.push(`## Issue: ${issue.title}`);
  if (issue.description?.trim()) {
    lines.push("");
    lines.push(escapeFence(issue.description.trim()));
  }
  lines.push("");
  return lines.join("\n");
}

// ── Seed resolution (from-linear) ──────────────────────────────────────────

export async function buildSeedFromLinear(
  input: SeedFromLinearInput,
  deps: SeedFromLinearDependencies,
): Promise<BuildSeedResult> {
  const issue = await deps.fetchIssueWithAttachments(input.issueId);
  if (!issue.ok) return issue;

  const pr = findLinkedGitHubPr(issue.data);

  return {
    ok: true,
    data: {
      source: pr ? "github-integration" : "none",
      branch: pr?.branch ?? (issue.data.branchName || null),
      conversationMarkdown: buildIssueHeader(issue.data),
    },
  };
}
