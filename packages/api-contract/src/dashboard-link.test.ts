import { describe, expect, it } from "bun:test";
import { formatArtifactLink } from "./dashboard-link";

describe("formatArtifactLink", () => {
  it("selects the worktree in the hash and names the artifact in the query", () => {
    expect(formatArtifactLink("http://localhost:5111", "webmux", "feat/nested x", "plan-2")).toBe(
      "http://localhost:5111/?artifact=plan-2#webmux/feat/nested%20x",
    );
  });
});
