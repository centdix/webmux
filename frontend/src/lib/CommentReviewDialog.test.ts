import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrEntry } from "./types";

vi.mock("./api", () => {
  return {
    sendWorktreePrompt: vi.fn(async () => ({ ok: true, delivery: "typed" })),
  };
});

import CommentReviewDialog from "./CommentReviewDialog.svelte";
import { sendWorktreePrompt } from "./api";

const originalDialogShowModal = HTMLDialogElement.prototype.showModal;
const originalDialogClose = HTMLDialogElement.prototype.close;

const pr: PrEntry = {
  repo: "org/repo",
  number: 7,
  state: "open",
  isDraft: false,
  reviewDecision: "none",
  url: "https://github.com/org/repo/pull/7",
  updatedAt: "2026-01-01T00:00:00Z",
  ciStatus: "failed",
  ciChecks: [{ name: "test", status: "failed", url: null, jobId: 42 }],
  comments: [{ type: "comment", author: "reviewer", body: "Please rename this", createdAt: "2026-01-01T00:00:00Z" }],
};

describe("CommentReviewDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

  it("sends the selected comments to the worktree by id", async () => {
    render(CommentReviewDialog, {
      props: { project: "myproject", pr, worktreeId: "wt-review", onclose: vi.fn(), onsendsuccess: vi.fn() },
    });

    await fireEvent.click(await screen.findByRole("button", { name: "Send 1 to agent" }));

    expect(sendWorktreePrompt).toHaveBeenCalledWith(
      "myproject",
      "wt-review",
      expect.objectContaining({ text: expect.stringContaining("Please rename this") }),
    );
  });
});
