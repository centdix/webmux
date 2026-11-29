import { describe, expect, it } from "vitest";
import { artifactDisplayPath } from "./artifacts";

describe("artifactDisplayPath", () => {
  it("makes paths inside the worktree relative", () => {
    expect(artifactDisplayPath("/a/wt/docs/plan.md", "/a/wt")).toBe("docs/plan.md");
  });

  it("handles a trailing slash on the worktree dir", () => {
    expect(artifactDisplayPath("/a/wt/docs/plan.md", "/a/wt/")).toBe("docs/plan.md");
  });

  it("keeps paths outside the worktree absolute", () => {
    expect(artifactDisplayPath("/tmp/x.md", "/a/wt")).toBe("/tmp/x.md");
  });

  it("keeps the path when there is no worktree dir", () => {
    expect(artifactDisplayPath("/a/wt/x.md", null)).toBe("/a/wt/x.md");
  });

  it("does not treat a sibling dir sharing a prefix as inside", () => {
    expect(artifactDisplayPath("/a/wt2/x", "/a/wt")).toBe("/a/wt2/x");
  });
});
