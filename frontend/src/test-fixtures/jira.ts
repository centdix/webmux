import type { JiraIssue } from "../lib/types";

export function createJiraIssue(key: string, title: string, overrides: Partial<JiraIssue> = {}): JiraIssue {
  return {
    key,
    title,
    url: `https://example.atlassian.net/browse/${key}`,
    projectKey: key.split("-")[0],
    status: { name: "In Progress", category: "indeterminate" },
    priority: "High",
    description: null,
    branchName: `${key}-${title.toLowerCase().replaceAll(" ", "-")}`,
    ...overrides,
  };
}
