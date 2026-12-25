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
  it("lists worktrees being created, open then closed, each newest first and undated ones last by branch", () => {
    const worktree = (branch: string, fields: Partial<WorktreeOrderFields>): WorktreeOrderFields => ({
      branch,
      creating: false,
      open: false,
      createdAt: null,
      ...fields,
    });
    const rows = [
      worktree("closed-undated-b", {}),
      worktree("closed-undated-a", {}),
      worktree("closed-old", { createdAt: "2026-03-01T00:00:00.000Z" }),
      worktree("closed-new", { createdAt: "2026-03-09T00:00:00.000Z" }),
      worktree("open-old", { open: true, createdAt: "2026-02-01T00:00:00.000Z" }),
      worktree("open-new", { open: true, createdAt: "2026-02-02T00:00:00.000Z" }),
      worktree("creating", { creating: true }),
    ];

    expect(rows.sort(compareWorktreeOrder).map((row) => row.branch)).toEqual([
      "creating",
      "open-new",
      "open-old",
      "closed-new",
      "closed-old",
      "closed-undated-a",
      "closed-undated-b",
    ]);
  });
});
