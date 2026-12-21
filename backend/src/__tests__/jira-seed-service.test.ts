import { describe, expect, it } from "bun:test";
import type { JiraIssue } from "@webmux/api-contract";
import type { JiraLookup } from "../adapters/acli";
import { buildSeedFromJira } from "../services/jira-seed-service";

const ISSUE: JiraIssue = {
  key: "ENG-123",
  url: "https://webmux-test.atlassian.net/browse/ENG-123",
  status: { name: "To Do", category: "new" },
  title: "Fix login",
  projectKey: "ENG",
  priority: "High",
  description: "Steps:\n\n```ts\nlogin();\n```",
  branchName: "ENG-123-fix-login",
};

function build(result: JiraLookup<JiraIssue>): ReturnType<typeof buildSeedFromJira> {
  return buildSeedFromJira({ integrationEnabled: true, issueKey: "ENG-123" }, { fetchIssue: async () => result });
}

describe("buildSeedFromJira", () => {
  it("brings the ticket's branch, link and text, its code blocks as they are", async () => {
    expect(await build({ ok: true, data: ISSUE })).toEqual({
      ok: true,
      data: {
        source: "none",
        branch: "ENG-123-fix-login",
        conversationMarkdown: `This worktree is for Jira ticket **ENG-123** — ${ISSUE.url}\n\n## Ticket: Fix login\n\n${ISSUE.description}`,
        issue: { key: "ENG-123", url: ISSUE.url },
      },
    });
  });

  it("leaves out a description the ticket does not have", async () => {
    expect(await build({ ok: true, data: { ...ISSUE, description: null } })).toMatchObject({
      data: { conversationMarkdown: expect.stringMatching(/## Ticket: Fix login$/) },
    });
  });

  it.each(["missing_cli", "unauthenticated"] as const)("preserves setup help for %s", async (reason) => {
    expect(await build({ ok: false, reason, error: "setup help" })).toEqual({
      ok: false,
      status: 503,
      error: "setup help",
    });
  });

  it("reports a generic lookup failure without passing through acli's output", async () => {
    expect(await build({ ok: false, reason: "failed", error: "internal error" })).toEqual({
      ok: false,
      status: 502,
      error: "Couldn't load this Jira ticket. Check the key and your access, then try again.",
    });
  });
});
