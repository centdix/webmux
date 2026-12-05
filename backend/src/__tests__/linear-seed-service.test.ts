import { describe, expect, it } from "bun:test";
import {
  applyFromLinearSeed,
  buildSeedFromLinear,
  resolveFromLinearTarget,
  type SeedFromLinearDependencies,
} from "../services/linear-seed-service";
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

describe("resolveFromLinearTarget", () => {
  const linked = { branch: "eng-1-linked", source: "github-integration" as const };
  const none = { branch: "eng-1-fresh", source: "none" as const };

  it("uses the existing branch from a linked seed when none was given", () => {
    expect(resolveFromLinearTarget({}, linked)).toEqual({ branch: "eng-1-linked", mode: "existing" });
  });

  it("keeps an explicit branch but still switches to existing mode for a linked seed", () => {
    expect(resolveFromLinearTarget({ branch: "my-branch" }, linked)).toEqual({ branch: "my-branch", mode: "existing" });
  });

  it("never overrides an explicit mode", () => {
    expect(resolveFromLinearTarget({ branch: "my-branch", mode: "new" }, linked)).toEqual({
      branch: "my-branch",
      mode: "new",
    });
  });

  it("leaves mode unset when the seed found nothing linked", () => {
    expect(resolveFromLinearTarget({}, none)).toEqual({ branch: "eng-1-fresh", mode: undefined });
    expect(resolveFromLinearTarget({ branch: "my-branch" }, none)).toEqual({ branch: "my-branch", mode: undefined });
  });

  it("does not pick existing mode without any branch", () => {
    expect(resolveFromLinearTarget({}, { branch: null, source: "github-integration" })).toEqual({
      branch: undefined,
      mode: undefined,
    });
  });
});

describe("applyFromLinearSeed", () => {
  const linked = { source: "github-integration" as const, branch: "eng-1-linked", conversationMarkdown: "HEADER" };
  const none = { source: "none" as const, branch: "eng-1-fresh", conversationMarkdown: "HEADER" };

  it("takes the branch from the seed when the request has none", () => {
    expect(applyFromLinearSeed({}, none).branch).toBe("eng-1-fresh");
  });

  it("keeps an explicit branch", () => {
    expect(applyFromLinearSeed({ branch: "mine" }, linked).branch).toBe("mine");
  });

  it("picks existing mode for a linked PR when mode is unset, but never overrides an explicit mode", () => {
    expect(applyFromLinearSeed({}, linked).mode).toBe("existing");
    expect(applyFromLinearSeed({ mode: "new" }, linked).mode).toBe("new");
    expect(applyFromLinearSeed({}, none).mode).toBeUndefined();
  });

  it("uses the issue header as the prompt when the request has none", () => {
    expect(applyFromLinearSeed({}, none).prompt).toBe("HEADER");
  });

  it("prefixes the user prompt with the issue header", () => {
    expect(applyFromLinearSeed({ prompt: "do it" }, none).prompt).toBe("HEADER\n\n---\n\ndo it");
  });
});
