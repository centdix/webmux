import { describe, expect, it } from "bun:test";
import { hubApiPaths, PROJECT_API_ROOT } from "@webmux/api-contract";
import {
  compareWorktreeOrder,
  deriveProjectPrefix,
  isValidBranchName,
  RESERVED_PROJECT_PREFIXES,
  slugify,
  type WorktreeOrderFields,
} from "../domain/policies";

describe("isValidBranchName", () => {
  it.each(["feature/search", "ENG-123-fix-login", "fix_1.2"])("accepts %s", (branch) => {
    expect(isValidBranchName(branch)).toBe(true);
  });

  it.each(["", "bad..name", "with space", "-leading", "trailing/", "a:b", "name.lock"])("rejects %j", (branch) => {
    expect(isValidBranchName(branch)).toBe(false);
  });
});

describe("slugify", () => {
  it("lowercases and replaces non-alphanumerics with hyphens", () => {
    expect(slugify("My Project")).toBe("my-project");
    expect(slugify("Some_Repo.v2")).toBe("some-repo-v2");
  });

  it("collapses runs of hyphens and trims edges", () => {
    expect(slugify("--__foo bar__--")).toBe("foo-bar");
  });

  it("returns an empty string when nothing usable remains", () => {
    expect(slugify("***")).toBe("");
  });
});

describe("deriveProjectPrefix", () => {
  it("returns the basename when no collision", () => {
    expect(deriveProjectPrefix("/home/me/projects/webmux", [])).toBe("webmux");
    expect(deriveProjectPrefix("/srv/widgets/", [])).toBe("widgets");
  });

  it("falls back to a default when the basename has no alphanumerics", () => {
    expect(deriveProjectPrefix("/repo/...", [])).toBe("webmux");
  });

  it("appends -2, -3, ... to avoid collisions", () => {
    expect(deriveProjectPrefix("/a/webmux", ["webmux"])).toBe("webmux-2");
    expect(deriveProjectPrefix("/a/webmux", ["webmux", "webmux-2"])).toBe("webmux-3");
  });

  it("sanitizes weird basenames", () => {
    expect(deriveProjectPrefix("/projects/My Cool App!", [])).toBe("my-cool-app");
  });

  it("never returns a reserved prefix even when the basename matches one", () => {
    expect(deriveProjectPrefix("/srv/api", [])).toBe("api-2");
    expect(deriveProjectPrefix("/srv/ws", [])).toBe("ws-2");
    expect(deriveProjectPrefix("/srv/assets", [])).toBe("assets-2");
    expect(deriveProjectPrefix("/srv/worktrees", [])).toBe("worktrees-2");
  });

  it("reserves every static hub segment under the project mount point", () => {
    const staticSegments = Object.values(hubApiPaths)
      .filter((path) => path.startsWith(`${PROJECT_API_ROOT}/`))
      .map((path) => path.slice(PROJECT_API_ROOT.length + 1).split("/")[0])
      .filter((segment) => !segment.startsWith(":"));
    expect(staticSegments.length).toBeGreaterThan(0);
    for (const segment of staticSegments) {
      expect(RESERVED_PROJECT_PREFIXES.has(segment)).toBe(true);
    }
  });
});

describe("compareWorktreeOrder", () => {
  const worktree = (branch: string, fields: Partial<WorktreeOrderFields> = {}): WorktreeOrderFields => ({
    branch,
    creating: false,
    open: false,
    prStates: [],
    ...fields,
  });

  it("ranks worktrees being created above open ones, whatever their name", () => {
    const rows = [worktree("alpha", { open: true }), worktree("zulu", { creating: true, open: true })];

    expect([...rows].sort(compareWorktreeOrder).map((row) => row.branch)).toEqual(["zulu", "alpha"]);
  });

  it("ranks open worktrees above every closed one", () => {
    const rows = [worktree("closed-open-pr", { prStates: ["open"] }), worktree("open-no-pr", { open: true })];

    expect([...rows].sort(compareWorktreeOrder).map((row) => row.branch)).toEqual(["open-no-pr", "closed-open-pr"]);
  });

  it("ranks closed worktrees by pr state, then no pr at all", () => {
    const rows = [
      worktree("no-pr"),
      worktree("merged-pr", { prStates: ["merged"] }),
      worktree("open-pr", { prStates: ["open"] }),
      worktree("closed-pr", { prStates: ["closed"] }),
    ];

    expect([...rows].sort(compareWorktreeOrder).map((row) => row.branch)).toEqual([
      "open-pr",
      "closed-pr",
      "merged-pr",
      "no-pr",
    ]);
  });

  it("promotes a worktree whose repos disagree on pr state if any pr is open", () => {
    const rows = [
      worktree("all-merged", { prStates: ["merged", "merged"] }),
      worktree("one-open", { prStates: ["merged", "open"] }),
    ];

    expect([...rows].sort(compareWorktreeOrder).map((row) => row.branch)).toEqual(["one-open", "all-merged"]);
  });

  it("falls back to branch name within the same rank", () => {
    const rows = [worktree("zulu", { open: true }), worktree("alpha", { open: true })];

    expect([...rows].sort(compareWorktreeOrder).map((row) => row.branch)).toEqual(["alpha", "zulu"]);
  });
});
