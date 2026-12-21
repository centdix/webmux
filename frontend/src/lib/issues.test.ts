import { describe, expect, it } from "vitest";
import { createJiraIssue } from "../test-fixtures/jira";
import { fromJiraIssue, fromLinearIssue, issueSource, matchesIssueSearch } from "./issues";
import type { LinearIssue } from "./types";

const linearIssue: LinearIssue = {
  id: "uuid",
  identifier: "ENG-123",
  title: "Fix login",
  description: "Users see an error",
  priority: 2,
  priorityLabel: "High",
  url: "https://linear.app/example/issue/ENG-123",
  branchName: "eng-123-fix-login",
  dueDate: null,
  updatedAt: "2026-10-01T00:00:00.000Z",
  state: { name: "Todo", color: "#e2e2e2", type: "unstarted" },
  team: { name: "Engineering", key: "ENG" },
  labels: [],
  project: "Auth",
};

describe("tracker issues", () => {
  it("sends each issue to its own tracker when both have the same key", () => {
    expect(issueSource(fromLinearIssue(linearIssue))).toEqual({ fromLinear: { issueId: "ENG-123" } });
    expect(issueSource(fromJiraIssue(createJiraIssue("ENG-123", "Fix login")))).toEqual({
      fromJira: { issueKey: "ENG-123" },
    });
  });

  it("finds a Jira ticket by key or title, in any case", () => {
    const ticket = fromJiraIssue(createJiraIssue("ENG-123", "Fix login", { description: "Clear the cookie" }));

    expect(matchesIssueSearch(ticket, "eng-12")).toBe(true);
    expect(matchesIssueSearch(ticket, "LOGIN")).toBe(true);
    expect(matchesIssueSearch(ticket, "cookie")).toBe(false);
  });

  it("finds a Linear issue by title or description only", () => {
    const issue = fromLinearIssue(linearIssue);

    expect(matchesIssueSearch(issue, "login")).toBe(true);
    expect(matchesIssueSearch(issue, "an error")).toBe(true);
    expect(matchesIssueSearch(issue, "ENG-123")).toBe(false);
  });
});
