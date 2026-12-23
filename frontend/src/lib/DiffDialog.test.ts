import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./api", () => {
  const client = { fetchWorktreeDiff: vi.fn() };
  return { projectApi: vi.fn(() => client), sendWorktreePrompt: vi.fn() };
});

import DiffDialog from "./DiffDialog.svelte";
import DiffDialogHost from "../test-fixtures/DiffDialogHost.svelte";
import { projectApi, sendWorktreePrompt } from "./api";
import { DIFF_REVIEW_ID, saveMarkdownReview } from "./markdown-review-storage";

const api = projectApi("myproject");

const originalDialogShowModal = HTMLDialogElement.prototype.showModal;
const originalDialogClose = HTMLDialogElement.prototype.close;

describe("DiffDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement): void {
      this.open = true;
    });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement): void {
      this.open = false;
    });
  });

  afterEach(() => {
    cleanup();
    HTMLDialogElement.prototype.showModal = originalDialogShowModal;
    HTMLDialogElement.prototype.close = originalDialogClose;
  });

  it("shows git status entries and a Cursor link when available", async () => {
    vi.mocked(api.fetchWorktreeDiff).mockResolvedValue({
      branchDiff: null,
      uncommitted: "",
      uncommittedTruncated: false,
      gitStatus: "A  src/new-file.ts\nD  src/old-file.ts",
      unpushedCommits: [],
    });

    render(DiffDialog, {
      props: {
        project: "myproject",
        worktreeId: "wt-1",
        branch: "feature/status",
        ideUrl: "cursor://file/tmp/feature/status",
        onclose: vi.fn(),
      },
    });

    const statusOutput = await screen.findByText(
      (_content, node) => node?.tagName === "PRE" && node.textContent?.includes("src/new-file.ts") === true,
    );

    expect(projectApi).toHaveBeenCalledWith("myproject");
    expect(api.fetchWorktreeDiff).toHaveBeenCalledWith({ params: { id: "wt-1" } });
    expect(screen.getByRole("button", { name: "Git status (2)" })).toHaveClass("active");
    expect(statusOutput.textContent).toContain("A  src/new-file.ts");
    expect(statusOutput.textContent).toContain("D  src/old-file.ts");
    expect(screen.getByRole("link", { name: "Cursor" })).toHaveAttribute("href", "cursor://file/tmp/feature/status");
  });

  it("shows a VS Code link when the ideUrl uses the vscode scheme", async () => {
    vi.mocked(api.fetchWorktreeDiff).mockResolvedValue({
      branchDiff: null,
      uncommitted: "",
      uncommittedTruncated: false,
      gitStatus: "A  src/new-file.ts",
      unpushedCommits: [],
    });

    render(DiffDialog, {
      props: {
        project: "myproject",
        worktreeId: "wt-1",
        branch: "feature/status",
        ideUrl: "vscode://file/tmp/feature/status",
        onclose: vi.fn(),
      },
    });

    await screen.findByRole("button", { name: "Git status (1)" });

    expect(screen.getByRole("link", { name: "VS Code" })).toHaveAttribute("href", "vscode://file/tmp/feature/status");
  });

  it("renders uncommitted diffs with the app's dark color scheme", async () => {
    vi.mocked(api.fetchWorktreeDiff).mockResolvedValue({
      branchDiff: null,
      uncommitted:
        "diff --git a/src/example.ts b/src/example.ts\nindex e69de29..4b825dc 100644\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -0,0 +1 @@\n+const value = 1;\n",
      uncommittedTruncated: false,
      gitStatus: "",
      unpushedCommits: [],
    });

    const { container } = render(DiffDialog, {
      props: {
        project: "myproject",
        worktreeId: "wt-1",
        branch: "feature/diff-colors",
        onclose: vi.fn(),
      },
    });

    await screen.findByRole("button", { name: "Current diff" });

    expect(container.querySelector(".d2h-wrapper")).toHaveClass("d2h-dark-color-scheme");
  });

  it("opens on the whole branch when it has commits, with a draft per diff", async () => {
    const diffOf = (line: string): string =>
      `diff --git a/a.ts b/a.ts\nindex 1111111..2222222 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+${line}\n`;
    vi.mocked(sendWorktreePrompt).mockResolvedValue({ ok: true, delivery: "typed" });
    vi.mocked(api.fetchWorktreeDiff).mockResolvedValue({
      branchDiff: { base: "origin/main", diff: diffOf("committed"), truncated: false },
      uncommitted: diffOf("pending"),
      uncommittedTruncated: false,
      gitStatus: " M a.ts",
      unpushedCommits: [],
    });
    const { container } = render(DiffDialog, {
      props: { project: "myproject", worktreeId: "wt-1", branch: "feature/x", onclose: vi.fn() },
    });

    expect(await screen.findByRole("button", { name: "Branch vs origin/main" })).toHaveClass("active");
    expect(screen.queryByText("pending")).toBeNull();
    const cell = container.querySelector(".d2h-ins.d2h-code-linenumber");
    if (!cell) throw new Error("no added line");
    await fireEvent.pointerDown(cell);
    await fireEvent.pointerUp(cell);
    await fireEvent.input(screen.getByRole("textbox", { name: "Comment" }), { target: { value: "Why?" } });

    await fireEvent.click(screen.getByRole("button", { name: "Current diff" }));
    expect(screen.getByText("pending")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Branch vs origin/main" }));
    expect(screen.getByRole("textbox", { name: "Comment" })).toHaveProperty("value", "Why?");

    await fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
    await fireEvent.click(screen.getByRole("button", { name: "Send 1 comment to agent" }));
    expect(vi.mocked(sendWorktreePrompt).mock.calls[0][2].text).toBe(
      "Please address these comments on this branch, uncommitted changes included (git diff --merge-base origin/main):\n\na.ts [L1]\n> +committed\nWhy?",
    );
  });

  it("keeps pending comments reachable once the diff is gone", async () => {
    saveMarkdownReview(
      { project: "myproject", worktreeId: "wt-1", documentId: DIFF_REVIEW_ID },
      {
        comments: [
          {
            id: "c1",
            anchor: { quote: "+x", prefix: "", suffix: "", heading: "a.ts" },
            text: "Why?",
            sendOriginal: false,
          },
        ],
        instruction: "",
      },
    );
    vi.mocked(api.fetchWorktreeDiff).mockResolvedValue({
      branchDiff: null,
      uncommitted: "",
      uncommittedTruncated: false,
      gitStatus: "",
      unpushedCommits: [],
    });

    render(DiffDialog, {
      props: { project: "myproject", worktreeId: "wt-1", branch: "feature/done", onclose: vi.fn() },
    });

    expect(await screen.findByRole("button", { name: "1 comment" })).toBeTruthy();
    expect(screen.getByText("No changes left")).toBeTruthy();
  });

  it("does not refetch when the parent passes a fresh worktree object with the same id", async () => {
    vi.mocked(api.fetchWorktreeDiff).mockResolvedValue({
      branchDiff: null,
      uncommitted: "",
      uncommittedTruncated: false,
      gitStatus: "M  src/a.ts",
      unpushedCommits: [],
    });

    const { rerender } = render(DiffDialogHost, {
      props: { worktree: { id: "wt-1", branch: "feature/poll" } },
    });
    await screen.findByRole("button", { name: "Git status (1)" });

    await rerender({ worktree: { id: "wt-1", branch: "feature/poll" } });

    expect(api.fetchWorktreeDiff).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Loading diff...")).toBeNull();
  });
});
