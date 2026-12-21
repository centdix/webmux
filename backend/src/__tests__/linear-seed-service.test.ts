import { describe, expect, it } from "bun:test";
import { buildSeedFromLinear, type SeedFromLinearDependencies } from "../services/linear-seed-service";
import type { LinearAttachment } from "../services/linear-service";

describe("buildSeedFromLinear", () => {
  function makeDeps(attachments: LinearAttachment[] = [], branchName = "fallback-branch"): SeedFromLinearDependencies {
    return {
      fetchIssueWithAttachments: async (id) => ({
        ok: true,
        data: {
          identifier: id,
          title: "t",
          description: "Issue body here",
          url: `https://linear.app/${id}`,
          branchName,
          attachments,
        },
      }),
    };
  }

  it("uses the branch of a linked GitHub PR", async () => {
    const result = await buildSeedFromLinear(
      { issueId: "ENG-2" },
      makeDeps(
        [
          {
            url: "https://github.com/org/repo/pull/12",
            sourceType: "github",
            metadata: { state: "open", branchName: "feat/foo" },
            createdAt: "2026-05-10T00:00:00.000Z",
          },
        ],
        "",
      ),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.source).toBe("github-integration");
      expect(result.data.branch).toBe("feat/foo");
    }
  });

  it("returns source=none without a linked PR, but still includes the issue body", async () => {
    const result = await buildSeedFromLinear({ issueId: "ENG-3" }, makeDeps());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.source).toBe("none");
      expect(result.data.branch).toBe("fallback-branch");
      expect(result.data.conversationMarkdown).toContain("ENG-3");
      expect(result.data.conversationMarkdown).toContain("Issue body here");
      expect(result.data.conversationMarkdown).toContain("Fixes ENG-3");
    }
  });

  it("ignores attachments that are not GitHub PRs", async () => {
    const result = await buildSeedFromLinear(
      { issueId: "ENG-4" },
      makeDeps([
        {
          url: "https://linear.app/asset/x",
          sourceType: null,
          metadata: null,
          createdAt: "2026-05-11T00:00:00.000Z",
        },
      ]),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.source).toBe("none");
      expect(result.data.branch).toBe("fallback-branch");
    }
  });

  it("propagates a failed issue lookup", async () => {
    const result = await buildSeedFromLinear(
      { issueId: "ENG-5" },
      {
        fetchIssueWithAttachments: async () => ({ ok: false, error: "Linear issue not found: ENG-5", status: 404 }),
      },
    );
    expect(result).toEqual({ ok: false, error: "Linear issue not found: ENG-5", status: 404 });
  });
});
