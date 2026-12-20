import { afterEach, describe, expect, it, vi } from "vitest";
import { loadMarkdownReview, markdownReviewStorageKey, saveMarkdownReview } from "./markdown-review-storage";
import type { MarkdownReview } from "./types";

const target = { project: "p", worktreeId: "wt-1", artifactId: "a1" };
const review: MarkdownReview = {
  comments: [
    {
      id: "c1",
      anchor: { quote: "q", prefix: "", suffix: "", heading: null },
      text: "note",
      sendOriginal: false,
    },
  ],
  instruction: "Only the plan",
};

describe("markdown review storage", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("round-trips a review and removes it once empty", () => {
    expect(saveMarkdownReview(target, review)).toBe(true);
    expect(loadMarkdownReview(target)).toEqual(review);
    saveMarkdownReview(target, { comments: [], instruction: "" });
    expect(localStorage.getItem(markdownReviewStorageKey(target))).toBeNull();
  });

  it("keeps reviews of different projects, worktrees and artifacts apart", () => {
    saveMarkdownReview(target, review);
    for (const other of [
      { ...target, project: "q" },
      { ...target, worktreeId: "wt-2" },
      { ...target, artifactId: "a2" },
    ]) {
      expect(loadMarkdownReview(other).comments).toEqual([]);
    }
    expect(markdownReviewStorageKey({ project: "a:b", worktreeId: "c", artifactId: "d" })).not.toBe(
      markdownReviewStorageKey({ project: "a", worktreeId: "b:c", artifactId: "d" }),
    );
  });

  it("ignores corrupt data and drops malformed comments", () => {
    localStorage.setItem(markdownReviewStorageKey(target), "{not json");
    expect(loadMarkdownReview(target)).toEqual({ comments: [], instruction: "" });
    localStorage.setItem(
      markdownReviewStorageKey(target),
      JSON.stringify({ comments: [{ id: "x" }, review.comments[0]], instruction: 3 }),
    );
    expect(loadMarkdownReview(target)).toEqual({ comments: review.comments, instruction: "" });
  });

  it("reports when the browser refuses to store", () => {
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    expect(saveMarkdownReview(target, review)).toBe(false);
  });
});
