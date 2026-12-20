import { beforeEach, describe, expect, it } from "vitest";
import type { AppConfig, PrEntry } from "./types";
import {
  LAST_PROJECT_STORAGE_KEY,
  LAST_SELECTED_WORKTREE_STORAGE_KEY,
  LEGACY_SIDEBAR_WIDTH_STORAGE_KEY,
  MAX_SIDEBAR_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
  WEB_CHAT_UI_STORAGE_KEY,
  FAVORITE_WORKTREE_KEYS_STORAGE_KEY,
  ideLabelForUrl,
  loadFavoriteWorktreeKeys,
  loadLastProject,
  loadSavedSelectedWorktree,
  loadSavedSidebarWidth,
  loadUseWebChatUi,
  makeIdeUrl,
  projectRepos,
  randomUuid,
  resolveSelectedId,
  prBadgeClass,
  prStateTextClass,
  saveFavoriteWorktreeKeys,
  saveLastProject,
  saveSelectedWorktree,
  saveSidebarWidth,
  saveUseWebChatUi,
  timeAgo,
} from "./utils";

describe("sidebar width persistence", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("defaults, and reads back a saved width within bounds", () => {
    expect(loadSavedSidebarWidth()).toBe(268);
    saveSidebarWidth(300.4);
    expect(loadSavedSidebarWidth()).toBe(300);
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, "9000");
    expect(loadSavedSidebarWidth()).toBe(MAX_SIDEBAR_WIDTH);
  });

  it("widens a width saved before the project rail by the rail, once", () => {
    localStorage.setItem(LEGACY_SIDEBAR_WIDTH_STORAGE_KEY, "250");

    expect(loadSavedSidebarWidth()).toBe(298);
    expect(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe("298");
    expect(localStorage.getItem(LEGACY_SIDEBAR_WIDTH_STORAGE_KEY)).toBeNull();
    expect(loadSavedSidebarWidth()).toBe(298);
  });

  it("keeps a migrated width within bounds and prefers the new key", () => {
    localStorage.setItem(LEGACY_SIDEBAR_WIDTH_STORAGE_KEY, "480");
    expect(loadSavedSidebarWidth()).toBe(MAX_SIDEBAR_WIDTH);
    expect(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe(String(MAX_SIDEBAR_WIDTH));

    localStorage.setItem(LEGACY_SIDEBAR_WIDTH_STORAGE_KEY, "200");
    expect(loadSavedSidebarWidth()).toBe(MAX_SIDEBAR_WIDTH);
  });
});

describe("worktree selection persistence", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("keeps the saved worktree before the first successful worktree load", () => {
    expect(resolveSelectedId("wt-last-used", undefined, [], false)).toBe("wt-last-used");
  });

  it("keeps the current selection when that worktree still exists", () => {
    expect(resolveSelectedId("wt-last-used", { id: "wt-last-used" }, [{ id: "wt-last-used", mux: "✗" }], true)).toBe(
      "wt-last-used",
    );
  });

  it("falls back to an open worktree when the saved one is gone", () => {
    expect(
      resolveSelectedId(
        "wt-missing",
        undefined,
        [
          { id: "wt-first", mux: "✗" },
          { id: "wt-open", mux: "✓" },
        ],
        true,
      ),
    ).toBe("wt-open");
  });

  it("stores and clears the last selected worktree per project", () => {
    saveSelectedWorktree("proj-a", "feature/last-used");

    expect(loadSavedSelectedWorktree("proj-a")).toBe("feature/last-used");
    expect(loadSavedSelectedWorktree("proj-b")).toBeNull();
    expect(localStorage.getItem(`${LAST_SELECTED_WORKTREE_STORAGE_KEY}:proj-a`)).toBe("feature/last-used");

    saveSelectedWorktree("proj-a", null);

    expect(loadSavedSelectedWorktree("proj-a")).toBeNull();
    expect(localStorage.getItem(`${LAST_SELECTED_WORKTREE_STORAGE_KEY}:proj-a`)).toBeNull();
  });

  it("stores and clears the last opened project", () => {
    saveLastProject("proj-a");

    expect(loadLastProject()).toBe("proj-a");
    expect(localStorage.getItem(LAST_PROJECT_STORAGE_KEY)).toBe("proj-a");

    saveLastProject(null);

    expect(loadLastProject()).toBeNull();
  });

  it("stores favorites of every project by worktree key and clears them when empty", () => {
    saveFavoriteWorktreeKeys(new Set(["proj-a:wt-1", "proj-b:wt-1"]));

    expect(loadFavoriteWorktreeKeys()).toEqual(new Set(["proj-a:wt-1", "proj-b:wt-1"]));

    saveFavoriteWorktreeKeys(new Set());

    expect(localStorage.getItem(FAVORITE_WORKTREE_KEYS_STORAGE_KEY)).toBeNull();
  });

  it("ignores malformed favorite worktrees data", () => {
    localStorage.setItem(FAVORITE_WORKTREE_KEYS_STORAGE_KEY, "not json");

    expect(loadFavoriteWorktreeKeys()).toEqual(new Set());
  });

  it("stores and clears the web chat UI preference", () => {
    expect(loadUseWebChatUi()).toBe(false);

    saveUseWebChatUi(true);

    expect(loadUseWebChatUi()).toBe(true);
    expect(localStorage.getItem(WEB_CHAT_UI_STORAGE_KEY)).toBe("true");

    saveUseWebChatUi(false);

    expect(loadUseWebChatUi()).toBe(false);
    expect(localStorage.getItem(WEB_CHAT_UI_STORAGE_KEY)).toBeNull();
  });
});

describe("makeIdeUrl", () => {
  it("returns null when dir is falsy", () => {
    expect(makeIdeUrl(null, null, "cursor")).toBeNull();
    expect(makeIdeUrl(undefined, null, "vscode")).toBeNull();
  });

  it("builds a local cursor:// URL", () => {
    expect(makeIdeUrl("/tmp/repo", null, "cursor")).toBe("cursor://file/tmp/repo");
  });

  it("builds an ssh cursor:// URL", () => {
    expect(makeIdeUrl("/tmp/repo", "devbox", "cursor")).toBe("cursor://vscode-remote/ssh-remote+devbox/tmp/repo");
  });

  it("builds a local vscode:// URL", () => {
    expect(makeIdeUrl("/tmp/repo", null, "vscode")).toBe("vscode://file/tmp/repo");
  });

  it("builds an ssh vscode:// URL", () => {
    expect(makeIdeUrl("/tmp/repo", "devbox", "vscode")).toBe("vscode://vscode-remote/ssh-remote+devbox/tmp/repo");
  });
});

describe("projectRepos", () => {
  const config: AppConfig = {
    name: "repo",
    profiles: [],
    agents: [],
    defaultProfileName: "",
    defaultAgentId: "claude",
    autoName: false,
    startupEnvs: {},
    linkedRepos: [{ alias: "shared", dir: "/repos/shared" }, { alias: "remote-only" }],
    linearAutoCreateWorktrees: false,
    autoRemoveOnMerge: false,
    defaultAgentMode: "terminal",
    projectDir: "/repos/app",
    mainBranch: "trunk",
    ide: "vscode",
  };

  it("lists the project's own repo, then its linked repos with a directory", () => {
    expect(projectRepos(config, "")).toEqual([
      { repo: null, label: "trunk", ideUrl: "vscode://file/repos/app" },
      { repo: "shared", label: "shared", ideUrl: "vscode://file/repos/shared" },
    ]);
  });

  it("only offers pulling main until the config loads", () => {
    expect(projectRepos(undefined, "")).toEqual([{ repo: null, label: "main", ideUrl: null }]);
  });
});

describe("ideLabelForUrl", () => {
  it("labels a cursor:// URL as Cursor", () => {
    expect(ideLabelForUrl("cursor://file/tmp/repo")).toBe("Cursor");
  });

  it("labels a vscode:// URL as VS Code", () => {
    expect(ideLabelForUrl("vscode://file/tmp/repo")).toBe("VS Code");
  });

  it("falls back to Cursor for an unrecognized scheme", () => {
    expect(ideLabelForUrl("foo://file/tmp/repo")).toBe("Cursor");
  });
});

describe("PR draft styling", () => {
  const pr = (over: Partial<PrEntry>): Pick<PrEntry, "state" | "isDraft"> => ({
    state: "open",
    isDraft: false,
    ...over,
  });

  it("mutes a draft PR and keeps a ready-for-review PR highlighted", () => {
    expect(prStateTextClass(pr({ isDraft: true }))).toBe("text-muted");
    expect(prStateTextClass(pr({}))).toBe("text-primary");
  });

  it("badges a draft PR as muted and a ready-for-review PR as open", () => {
    expect(prBadgeClass(pr({ isDraft: true }))).toBe("bg-muted/20 text-muted");
    expect(prBadgeClass(pr({}))).toBe("bg-success/20 text-success");
  });

  it("keeps merged and closed colors regardless of the draft flag", () => {
    expect(prBadgeClass(pr({ state: "merged", isDraft: true }))).toBe("bg-merged/20 text-merged");
    expect(prStateTextClass(pr({ state: "closed", isDraft: true }))).toBe("text-danger");
  });
});

describe("randomUuid", () => {
  it("returns distinct v4 UUIDs", () => {
    const ids = new Set(Array.from({ length: 20 }, () => randomUuid()));
    expect(ids.size).toBe(20);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("timeAgo", () => {
  const now = Date.parse("2026-12-14T12:00:00Z");

  it("reads compactly up to a month, then as a date", () => {
    expect(timeAgo("2026-12-14T11:59:30Z", now)).toBe("just now");
    expect(timeAgo("2026-12-14T11:55:00Z", now)).toBe("5m ago");
    expect(timeAgo("2026-12-14T09:00:00Z", now)).toBe("3h ago");
    expect(timeAgo("2026-12-12T12:00:00Z", now)).toBe("2d ago");
    expect(timeAgo("2026-10-01T12:00:00Z", now)).toBe(new Date("2026-10-01T12:00:00Z").toLocaleDateString());
  });
});
