import type { MarkdownAnchor, MarkdownComment, MarkdownReview, ReviewDraft } from "./types";

/** The document a review is about: an artifact, or a worktree's diff. */
export interface MarkdownReviewTarget {
  project: string;
  worktreeId: string;
  documentId: string;
}

/** The `documentId`s of the reviews of a worktree's diffs; artifact ids never look like these. */
export const DIFF_REVIEW_ID = "diff:uncommitted";
export const BRANCH_REVIEW_ID = "diff:branch";

const KEY_PREFIX = "wt-markdown-review:v1";

export function markdownReviewStorageKey(target: MarkdownReviewTarget): string {
  return [KEY_PREFIX, target.project, target.worktreeId, target.documentId].map(encodeURIComponent).join(":");
}

/** The comments being written when their viewer closed, by storage key: reopening it restores them. */
export const unsavedDrafts = new Map<string, ReviewDraft>();

export function emptyMarkdownReview(): MarkdownReview {
  return { comments: [], instruction: "" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseAnchor(value: unknown): MarkdownAnchor | null {
  if (!isRecord(value)) return null;
  const { quote, prefix, suffix, heading } = value;
  if (typeof quote !== "string" || !quote || typeof prefix !== "string" || typeof suffix !== "string") return null;
  if (heading !== null && typeof heading !== "string") return null;
  return { quote, prefix, suffix, heading };
}

function parseComment(value: unknown): MarkdownComment | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.text !== "string") return null;
  const anchor = parseAnchor(value.anchor);
  if (!anchor) return null;
  return { id: value.id, anchor, text: value.text, sendOriginal: value.sendOriginal === true };
}

/** The stored draft review, or an empty one when there is none or it can't be read. */
export function loadMarkdownReview(target: MarkdownReviewTarget): MarkdownReview {
  try {
    const raw = localStorage.getItem(markdownReviewStorageKey(target));
    if (!raw) return emptyMarkdownReview();
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || !Array.isArray(value.comments)) return emptyMarkdownReview();
    return {
      comments: value.comments.map(parseComment).filter((comment) => comment !== null),
      instruction: typeof value.instruction === "string" ? value.instruction : "",
    };
  } catch {
    return emptyMarkdownReview();
  }
}

/** Stores the draft review, removing it once empty. False when the browser won't store it. */
export function saveMarkdownReview(target: MarkdownReviewTarget, review: MarkdownReview): boolean {
  const key = markdownReviewStorageKey(target);
  try {
    if (review.comments.length === 0 && !review.instruction) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(review));
    return true;
  } catch {
    return false;
  }
}
