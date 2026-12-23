import { describe, expect, it } from "bun:test";
import {
  CreateWorktreeRequestSchema,
  PruneWorktreesRequestSchema,
  RemoveWorktreeRequestSchema,
  RegisterWorktreeArtifactRequestSchema,
  WorktreePaneOutputQuerySchema,
} from "./schemas";
import {
  AGENT_CHAT_MESSAGE_MAX_LENGTH,
  AgentChatEditQueuedRequestSchema,
  AgentChatSendRequestSchema,
} from "./agent-chat";

describe("CreateWorktreeRequestSchema", () => {
  it.each(["ENG-123", "WEB2-45", "A1B2-7"])("accepts the Jira key %s", (issueKey) => {
    const request = { fromJira: { issueKey }, branch: "my-branch", prompt: "Start with the tests" };
    expect(CreateWorktreeRequestSchema.parse(request)).toEqual(request);
  });

  it.each([
    "",
    "ENG",
    "ENG-",
    "-123",
    "123",
    "2WEB-45",
    "E-1",
    "eng-123",
    "ENG_1-2",
    " ENG-123",
    "ENG-123\n",
    "ENG-12a",
  ])("rejects the malformed Jira key %j", (issueKey) => {
    expect(CreateWorktreeRequestSchema.safeParse({ fromJira: { issueKey } }).success).toBe(false);
  });

  it("accepts ordinary and Linear requests unchanged", () => {
    for (const request of [{}, { branch: "plain", agent: "claude" }, { fromLinear: { issueId: "ENG-123" } }]) {
      expect(CreateWorktreeRequestSchema.parse(request)).toEqual(request);
    }
  });
});

describe("worktree artifact schemas", () => {
  it("requires a non-empty path and an optional title on register", () => {
    expect(RegisterWorktreeArtifactRequestSchema.parse({ path: "/a/plan.md", title: "Plan" })).toEqual({
      path: "/a/plan.md",
      title: "Plan",
    });
    expect(RegisterWorktreeArtifactRequestSchema.parse({ path: "/a/plan.md" })).toEqual({ path: "/a/plan.md" });
    expect(RegisterWorktreeArtifactRequestSchema.safeParse({ path: "" }).success).toBe(false);
    expect(RegisterWorktreeArtifactRequestSchema.safeParse({ title: "x" }).success).toBe(false);
  });
});

describe("RemoveWorktreeSchema", () => {
  it("accepts an empty body and the force and keepBranch options", () => {
    expect(RemoveWorktreeRequestSchema.parse({})).toEqual({});
    expect(RemoveWorktreeRequestSchema.parse({ force: true, keepBranch: true })).toEqual({
      force: true,
      keepBranch: true,
    });
    expect(RemoveWorktreeRequestSchema.safeParse({ force: "yes" }).success).toBe(false);
  });
});

describe("PruneWorktreesSchema", () => {
  it("accepts the branches confirmed from a dry run", () => {
    expect(PruneWorktreesRequestSchema.parse({ branches: ["feature/a"] })).toEqual({ branches: ["feature/a"] });
    expect(PruneWorktreesRequestSchema.parse({ dryRun: true })).toEqual({ dryRun: true });
  });
});

describe("WorktreePaneOutputQuerySchema", () => {
  it("reads lines from the query string and rejects a count below 1", () => {
    expect(WorktreePaneOutputQuerySchema.parse({ lines: "20" })).toEqual({ lines: 20 });
    expect(WorktreePaneOutputQuerySchema.parse({})).toEqual({});
    expect(WorktreePaneOutputQuerySchema.safeParse({ lines: "0" }).success).toBe(false);
    expect(WorktreePaneOutputQuerySchema.safeParse({ lines: "ten" }).success).toBe(false);
  });
});

describe("chat message schemas", () => {
  it("bound the text of a sent or queued message", () => {
    const longest = "x".repeat(AGENT_CHAT_MESSAGE_MAX_LENGTH);
    expect(AgentChatSendRequestSchema.safeParse({ text: longest }).success).toBe(true);
    expect(AgentChatSendRequestSchema.safeParse({ text: `${longest}x` }).success).toBe(false);
    expect(AgentChatEditQueuedRequestSchema.safeParse({ text: `${longest}x` }).success).toBe(false);
  });
});
