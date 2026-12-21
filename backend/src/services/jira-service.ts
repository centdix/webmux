import type { JiraIssue, JiraIssueAvailability } from "@webmux/api-contract";

export interface JiraLookupFailure {
  ok: false;
  /** `missing_cli` and `unauthenticated` need setup on the server: the ticket list reports them as its availability.
   *  `not_found` also covers a ticket the account may not see: Jira does not tell the two apart. */
  reason: Extract<JiraIssueAvailability, "missing_cli" | "unauthenticated"> | "not_found" | "failed";
  error: string;
}

/** The tickets assigned to the account. An empty list is a successful search. */
export type FetchJiraIssuesResult = { ok: true; data: JiraIssue[] } | JiraLookupFailure;

/** One ticket by key. */
export type FetchJiraIssueResult = { ok: true; data: JiraIssue } | JiraLookupFailure;
