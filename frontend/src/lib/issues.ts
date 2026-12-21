import type { CreateWorktreeRequest, JiraIssue, JiraIssueStatus, LinearIssue, TrackerIssue } from "./types";
import { markdownToLine } from "./markdown";
import { searchMatch } from "./utils";

/** Each Jira site names its own statuses, so a status gets the color of its category. */
export const JIRA_STATUS_COLORS: Record<JiraIssueStatus["category"], string> = {
  new: "var(--color-muted)",
  indeterminate: "var(--color-accent)",
  done: "var(--color-success)",
};

export function fromLinearIssue(issue: LinearIssue): TrackerIssue {
  return {
    provider: "linear",
    key: issue.identifier,
    url: issue.url,
    title: issue.title,
    description: issue.description,
    branchName: issue.branchName,
    status: { name: issue.state.name, color: issue.state.color },
    priority: issue.priorityLabel,
    scope: issue.project ? [issue.team.key, issue.project] : [issue.team.key],
    labels: issue.labels,
    dueDate: issue.dueDate,
  };
}

export function fromJiraIssue(issue: JiraIssue): TrackerIssue {
  return {
    provider: "jira",
    key: issue.key,
    url: issue.url,
    title: issue.title,
    description: issue.description,
    branchName: issue.branchName,
    status: { name: issue.status.name, color: JIRA_STATUS_COLORS[issue.status.category] },
    priority: issue.priority,
    scope: [],
    labels: [],
    dueDate: null,
  };
}

/** The description on one line. Only Jira's is Markdown to render. */
export function issuePreview(issue: TrackerIssue): string | null {
  return issue.provider === "jira" && issue.description ? markdownToLine(issue.description) : issue.description;
}

/** Jira tickets are found by key or title, Linear issues by title or description. */
export function matchesIssueSearch(issue: TrackerIssue, query: string): boolean {
  const fields = issue.provider === "jira" ? [issue.key, issue.title] : [issue.title, issue.description ?? ""];
  return fields.some((field) => searchMatch(query, field));
}

/** The field of a create request that names the issue. The server adds the issue's text to the prompt itself. */
export function issueSource(issue: TrackerIssue): Pick<CreateWorktreeRequest, "fromLinear" | "fromJira"> {
  return issue.provider === "jira" ? { fromJira: { issueKey: issue.key } } : { fromLinear: { issueId: issue.key } };
}
