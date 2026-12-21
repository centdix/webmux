import type { JiraIssue } from "@webmux/api-contract";
import type { JiraIssueLink } from "../domain/model";
import type { BuildSeedResult, IssueSeed } from "./issue-seed";
import type { JiraService } from "./jira-service";

export interface JiraSeed extends IssueSeed {
  /** Saved with the worktree. */
  issue: JiraIssueLink;
}

function buildTicketHeader(issue: JiraIssue): string {
  const header = `This worktree is for Jira ticket **${issue.key}** — ${issue.url}\n\n## Ticket: ${issue.title}`;
  return issue.description ? `${header}\n\n${issue.description}` : header;
}

export async function buildSeedFromJira(
  input: { integrationEnabled: boolean; issueKey: string },
  jira: Pick<JiraService, "fetchIssue">,
): Promise<BuildSeedResult<JiraSeed>> {
  if (!input.integrationEnabled) {
    return {
      ok: false,
      status: 503,
      error:
        "Jira is disabled for this project. Set `integrations.jira.enabled` to true in .webmux.yaml or .webmux.local.yaml, then restart webmux.",
    };
  }
  const result = await jira.fetchIssue(input.issueKey);
  if (!result.ok) {
    // acli localizes errors and does not expose Jira's HTTP status, even with --json.
    return result.reason === "failed"
      ? {
          ok: false,
          status: 502,
          error: "Couldn't load this Jira ticket. Check the key and your access, then try again.",
        }
      : { ok: false, status: 503, error: result.error };
  }
  const issue = result.data;
  return {
    ok: true,
    data: {
      source: "none",
      branch: issue.branchName,
      conversationMarkdown: buildTicketHeader(issue),
      issue: { key: issue.key, url: issue.url },
    },
  };
}
