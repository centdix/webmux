import { describe, expect, it } from "vitest";
import type { ProjectWorktreeList, WorktreeInfo } from "./types";
import {
  buildProjectHeaders,
  buildProjectSections,
  navigationKeys,
  projectHeaderTitle,
  projectInitials,
  projectTint,
  shownRows,
  uniqueProjectInitials,
  type ProjectSectionsOptions,
} from "./project-sections";

function createWorktree(branch: string, overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    project: "webmux",
    id: `wt-${branch}`,
    branch,
    label: null,
    managed: true,
    archived: false,
    agent: "idle",
    mux: "✓",
    path: `/repo/${branch}`,
    dir: `/repo/${branch}`,
    dirty: false,
    unpushed: false,
    status: "idle",
    elapsed: "",
    profile: null,
    agentName: null,
    agentLabel: null,
    agentTerminalStale: false,
    agentMode: null,
    agentWaiting: false,
    services: [],
    paneCount: 1,
    prs: [],
    linearIssue: null,
    jiraIssue: null,
    creating: false,
    creationPhase: null,
    tabs: [],
    activeTabId: null,
    ...overrides,
  };
}

function createProject(prefix: string, worktrees: WorktreeInfo[], error: string | null = null): ProjectWorktreeList {
  return { prefix, name: prefix, worktrees, pendingCreations: [], error };
}

describe("projectInitials", () => {
  it("takes the first letters of the first two words, else the first two letters", () => {
    expect(projectInitials("image-generator")).toBe("IG");
    expect(projectInitials("my_cool app")).toBe("MC");
    expect(projectInitials("webmux")).toBe("WE");
    expect(projectInitials("x")).toBe("X");
  });
});

describe("uniqueProjectInitials", () => {
  it("numbers the later projects whose initials collide, in registered order", () => {
    expect(uniqueProjectInitials(["web-app", "webmux", "web-api", "wild-ape"])).toEqual(["WA", "WE", "WA2", "WA3"]);
  });

  it("skips a suffixed value another project already has as its initials", () => {
    expect(uniqueProjectInitials(["x", "x2", "x"])).toEqual(["X", "X2", "X3"]);
  });
});

describe("projectTint", () => {
  it("gives the first eight projects distinct tints, then cycles", () => {
    const tints = Array.from({ length: 8 }, (_, index) => projectTint(index));
    expect(new Set(tints).size).toBe(8);
    expect(projectTint(8)).toBe(projectTint(0));
  });
});

describe("buildProjectHeaders", () => {
  it("keeps the given order and counts what needs you among active worktrees", () => {
    const headers = buildProjectHeaders(
      [
        createProject("webmux", [
          createWorktree("waiting", { agent: "waiting" }),
          createWorktree("error", { agent: "error" }),
          createWorktree("unread", { agent: "done" }),
          createWorktree("read", { agent: "done" }),
          createWorktree("closed", { agent: "waiting", mux: "" }),
          createWorktree("archived", { agent: "waiting", archived: true }),
        ]),
        createProject("images", [createWorktree("busy", { project: "images", agent: "working" })]),
        createProject("broken", [], "git exploded"),
      ],
      new Set(["webmux:wt-unread"]),
    );

    expect(headers.map((item) => [item.prefix, item.needsYou, item.running, item.error])).toEqual([
      ["webmux", 3, false, null],
      ["images", 0, true, null],
      ["broken", 0, false, "git exploded"],
    ]);
    expect(headers[0]?.initials).toBe("WE");
  });

  it("disambiguates colliding initials across projects", () => {
    const headers = buildProjectHeaders([createProject("web-app", []), createProject("web-api", [])], new Set());

    expect(headers.map((item) => item.initials)).toEqual(["WA", "WA2"]);
  });

  it("counts a worktree being created as running", () => {
    const [item] = buildProjectHeaders(
      [createProject("webmux", [createWorktree("new", { creating: true })])],
      new Set(),
    );

    expect(item?.running).toBe(true);
  });

  it("counts a creation still naming its branch as running", () => {
    const [item] = buildProjectHeaders(
      [
        {
          ...createProject("webmux", []),
          pendingCreations: [
            {
              project: "webmux",
              id: "wt-new",
              profile: "default",
              agentName: "claude",
              agentLabel: null,
              phase: "naming_branch",
            },
          ],
        },
      ],
      new Set(),
    );

    expect(item?.running).toBe(true);
  });

  it("titles a header with the name and its badges", () => {
    const [item] = buildProjectHeaders(
      [
        createProject(
          "webmux",
          [createWorktree("a", { agent: "waiting" }), createWorktree("b", { agent: "working" })],
          "boom",
        ),
      ],
      new Set(),
    );

    expect(item && projectHeaderTitle(item)).toBe("webmux · 1 needs you · agents running · failed to load");
  });
});

describe("project sections", () => {
  const projects = [
    createProject("webmux", [createWorktree("main"), createWorktree("old", { archived: true })]),
    createProject("images", [createWorktree("feat/img", { project: "images" })]),
    createProject("docs", [createWorktree("feat/doc", { project: "docs" })]),
  ];

  function build(overrides: Partial<ProjectSectionsOptions> = {}, list = projects) {
    const none = new Set<string>();
    return buildProjectSections(list, {
      query: "",
      favorites: none,
      notified: none,
      collapsed: none,
      unmanagedShown: none,
      archivedShown: none,
      movedProjects: new Map(),
      movedWorktrees: new Map(),
      ...overrides,
    });
  }

  function shownIds(sections: ReturnType<typeof build>): string[] {
    return shownRows(sections).map(({ worktree }) => `${worktree.project}/${worktree.branch}`);
  }

  it("lists every project's rows in order, leaving out collapsed projects and folded groups", () => {
    expect(shownIds(build())).toEqual(["webmux/main", "images/feat/img", "docs/feat/doc"]);

    const sections = build({ collapsed: new Set(["images"]), archivedShown: new Set(["webmux"]) });
    expect(sections.map(({ prefix, open }) => [prefix, open])).toEqual([
      ["webmux", true],
      ["images", false],
      ["docs", true],
    ]);
    expect(shownIds(sections)).toEqual(["webmux/main", "webmux/old", "docs/feat/doc"]);
  });

  it("searches every project, opening collapsed ones and leaving out those without a match", () => {
    const sections = build({ query: "feat", collapsed: new Set(["images"]) });

    expect(sections.map(({ prefix }) => prefix)).toEqual(["images", "docs"]);
    expect(shownIds(sections)).toEqual(["images/feat/img", "docs/feat/doc"]);
  });

  it("keeps a project whose only match is archived, or that failed to load, while searching", () => {
    const sections = build({ query: "old" }, [...projects, createProject("broken", [], "git exploded")]);

    expect(sections.map(({ prefix }) => prefix)).toEqual(["webmux", "broken"]);
  });

  it("puts a moved project in its place without changing any project's tint or initials", () => {
    const look = (sections: ReturnType<typeof build>) =>
      new Map(sections.map(({ prefix, tint, initials }) => [prefix, { tint, initials }]));
    const sections = build({ movedProjects: new Map([["docs", []]]) });

    expect(sections.map(({ prefix }) => prefix)).toEqual(["docs", "webmux", "images"]);
    expect(look(sections)).toEqual(look(build()));
  });

  it("steps from the selected row's place when its project is collapsed", () => {
    const sections = build({ collapsed: new Set(["images"]) });

    expect(navigationKeys(sections, "images:wt-feat/img")).toEqual([
      "webmux:wt-main",
      "images:wt-feat/img",
      "docs:wt-feat/doc",
    ]);
    expect(navigationKeys(sections, "webmux:wt-main")).toEqual(["webmux:wt-main", "docs:wt-feat/doc"]);
  });
});
