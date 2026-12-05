import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => ({ fetchWorktreeArtifacts: vi.fn() }));

import ArtifactsMenu from "./ArtifactsMenu.svelte";
import { fetchWorktreeArtifacts } from "./api";
import type { WorktreeArtifact } from "./types";

function artifact(id: string, overrides: Partial<WorktreeArtifact> = {}): WorktreeArtifact {
  return {
    id,
    path: `/tmp/wt/docs/${id}.md`,
    title: `Title ${id}`,
    kind: "markdown",
    url: `http://localhost:5111/?artifact=${id}#proj/main`,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    exists: true,
    mtimeMs: 1,
    size: 10,
    ...overrides,
  };
}

function renderMenu(props: Record<string, unknown> = {}): ReturnType<typeof render> {
  return render(ArtifactsMenu, {
    props: { project: "p", worktreeId: "wt-1", worktreeDir: "/tmp/wt", onselect: vi.fn(), ...props },
  });
}

describe("ArtifactsMenu", () => {
  beforeEach(() => {
    vi.mocked(fetchWorktreeArtifacts).mockReset();
  });
  afterEach(cleanup);

  it("shows the count badge and hides it at zero", async () => {
    vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([artifact("a"), artifact("b")]);
    renderMenu();
    expect(await screen.findByText("2")).toBeInTheDocument();
    cleanup();

    vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([]);
    renderMenu();
    await waitFor(() => expect(fetchWorktreeArtifacts).toHaveBeenCalledTimes(2));
    expect(screen.getByTitle("Artifacts").querySelector("span")).toBeNull();
  });

  it("lists titles and display paths when opened", async () => {
    vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([artifact("a"), artifact("b", { path: "/elsewhere/b.md" })]);
    renderMenu();
    await screen.findByText("2");
    await fireEvent.click(screen.getByTitle("Artifacts"));
    expect(await screen.findByText("Title a")).toBeInTheDocument();
    expect(screen.getByText("Title b")).toBeInTheDocument();
    expect(screen.getByText("docs/a.md")).toBeInTheDocument();
    expect(screen.getByText("/elsewhere/b.md")).toBeInTheDocument();
  });

  it("shows an empty state", async () => {
    vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([]);
    renderMenu();
    await fireEvent.click(screen.getByTitle("Artifacts"));
    expect(await screen.findByText(/No artifacts yet/)).toBeInTheDocument();
  });

  it("tags artifacts whose file is missing", async () => {
    vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([artifact("a", { exists: false }), artifact("b")]);
    renderMenu();
    await screen.findByText("2");
    await fireEvent.click(screen.getByTitle("Artifacts"));
    expect(await screen.findAllByText("missing")).toHaveLength(1);
  });

  it("calls onselect and closes the menu when an item is clicked", async () => {
    const a = artifact("a");
    const onselect = vi.fn();
    vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([a]);
    renderMenu({ onselect });
    await screen.findByText("1");
    await fireEvent.click(screen.getByTitle("Artifacts"));
    await fireEvent.click(await screen.findByText("Title a"));
    expect(onselect).toHaveBeenCalledWith(a);
    expect(screen.queryByText("Title a")).toBeNull();
  });

  it("updates the badge when the revision changes", async () => {
    vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([artifact("a")]);
    const { rerender } = renderMenu();
    await screen.findByText("1");
    vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([artifact("a"), artifact("b")]);
    await rerender({ revision: 7 });
    expect(await screen.findByText("2")).toBeInTheDocument();
  });

  it("refetches when the worktree changes", async () => {
    vi.mocked(fetchWorktreeArtifacts).mockResolvedValue([artifact("a")]);
    const { rerender } = renderMenu();
    await waitFor(() => expect(fetchWorktreeArtifacts).toHaveBeenCalledTimes(1));
    await rerender({ worktreeId: "wt-2" });
    await waitFor(() => expect(fetchWorktreeArtifacts).toHaveBeenLastCalledWith(expect.any(String), "wt-2"));
  });
});
