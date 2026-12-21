import type { BuildSeedResult } from "./issue-seed";
import { fetchIssueWithAttachments, findLinkedGitHubPr, type LinearIssueWithAttachments } from "./linear-service";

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
  lines.push(
    `When opening a PR, reference \`Fixes ${issue.identifier}\` in the title or body so Linear links it back automatically (Linear also auto-links PRs on the branch \`${issue.branchName}\`).`,
  );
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
