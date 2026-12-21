import { describe, expect, it } from "bun:test";
import { applyIssueSeed, resolveSeedTarget } from "../services/issue-seed";

describe("resolveSeedTarget", () => {
  const linked = { branch: "eng-1-linked", source: "github-integration" as const };
  const none = { branch: "eng-1-fresh", source: "none" as const };

  it("uses the existing branch from a linked seed when none was given", () => {
    expect(resolveSeedTarget({}, linked)).toEqual({ branch: "eng-1-linked", mode: "existing" });
  });

  it("keeps an explicit branch but still switches to existing mode for a linked seed", () => {
    expect(resolveSeedTarget({ branch: "my-branch" }, linked)).toEqual({ branch: "my-branch", mode: "existing" });
  });

  it("never overrides an explicit mode", () => {
    expect(resolveSeedTarget({ branch: "my-branch", mode: "new" }, linked)).toEqual({
      branch: "my-branch",
      mode: "new",
    });
  });

  it("leaves mode unset when the seed found nothing linked", () => {
    expect(resolveSeedTarget({}, none)).toEqual({ branch: "eng-1-fresh", mode: undefined });
    expect(resolveSeedTarget({ branch: "my-branch" }, none)).toEqual({ branch: "my-branch", mode: undefined });
  });

  it("does not pick existing mode without any branch", () => {
    expect(resolveSeedTarget({}, { branch: null, source: "github-integration" })).toEqual({
      branch: undefined,
      mode: undefined,
    });
  });
});

describe("applyIssueSeed", () => {
  const linked = { source: "github-integration" as const, branch: "eng-1-linked", conversationMarkdown: "HEADER" };
  const none = { source: "none" as const, branch: "eng-1-fresh", conversationMarkdown: "HEADER" };

  it("takes the branch from the seed when the request has none", () => {
    expect(applyIssueSeed({}, none).branch).toBe("eng-1-fresh");
  });

  it("keeps an explicit branch", () => {
    expect(applyIssueSeed({ branch: "mine" }, linked).branch).toBe("mine");
  });

  it("picks existing mode for a linked PR when mode is unset, but never overrides an explicit mode", () => {
    expect(applyIssueSeed({}, linked).mode).toBe("existing");
    expect(applyIssueSeed({ mode: "new" }, linked).mode).toBe("new");
    expect(applyIssueSeed({}, none).mode).toBeUndefined();
  });

  it("uses the issue header as the prompt when the request has none", () => {
    expect(applyIssueSeed({}, none).prompt).toBe("HEADER");
  });

  it("prefixes the user prompt with the issue header", () => {
    expect(applyIssueSeed({ prompt: "do it" }, none).prompt).toBe("HEADER\n\n---\n\ndo it");
  });
});
