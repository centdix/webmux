import { describe, expect, it } from "vitest";
import { agentBranches, creationSummary, toBranchName } from "./create-worktree";

describe("toBranchName", () => {
  it("trims the text and joins its words", () => {
    expect(toBranchName("  fix  login flow ")).toBe("fix-login-flow");
  });
});

describe("agentBranches", () => {
  it("prefixes the branch with the agent only when there are several", () => {
    expect(agentBranches(["claude"], "search")).toEqual(["search"]);
    expect(agentBranches(["claude", "codex"], "search")).toEqual(["claude-search", "codex-search"]);
  });
});

describe("creationSummary", () => {
  const plan = { existing: false, branch: "", baseBranch: "main", agentLabels: ["Claude"] };

  it.each([
    [plan, "New branch from main with Claude"],
    [{ ...plan, branch: "search" }, "New branch search from main with Claude"],
    [{ ...plan, existing: true, branch: "search" }, "Checks out search with Claude"],
    [
      { ...plan, branch: "search", agentLabels: ["Claude", "Codex"] },
      "2 new branches from main, one each for Claude and Codex",
    ],
  ])("describes %j", (input, expected) => {
    expect(creationSummary(input)).toBe(expected);
  });
});
