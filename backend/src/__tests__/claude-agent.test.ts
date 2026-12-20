import { describe, expect, it } from "bun:test";
import { encodeClaudeProjectDir } from "../agents/claude";

describe("encodeClaudeProjectDir", () => {
  it("encodes Claude project directories from cwd", () => {
    expect(encodeClaudeProjectDir("/tmp/worktrees/feature.one")).toBe("-tmp-worktrees-feature-one");
  });
});
