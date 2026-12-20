import { loadMarkdownReview, saveMarkdownReview, type MarkdownReviewTarget } from "./markdown-review-storage";
import type { MarkdownAnchor, MarkdownComment, MarkdownReview } from "./types";
import { randomUuid } from "./utils";

/** The draft review of one artifact: restored from and saved to the browser on every change. */
export class MarkdownReviewSession {
  readonly target: MarkdownReviewTarget;
  review = $state<MarkdownReview>({ comments: [], instruction: "" });
  /** False once the browser refused to store the draft: it lives only as long as the viewer. */
  persisted = $state(true);

  constructor(target: MarkdownReviewTarget) {
    this.target = target;
    this.review = loadMarkdownReview(target);
  }

  private save(): void {
    this.persisted = saveMarkdownReview(this.target, $state.snapshot(this.review));
  }

  add(anchor: MarkdownAnchor, text: string): MarkdownComment {
    const comment: MarkdownComment = { id: randomUuid(), anchor, text, sendOriginal: false };
    this.review.comments.push(comment);
    this.save();
    return comment;
  }

  update(id: string, change: Partial<Omit<MarkdownComment, "id">>): void {
    const comment = this.review.comments.find((candidate) => candidate.id === id);
    if (!comment) return;
    Object.assign(comment, change);
    this.save();
  }

  /** Points a comment at a new passage. */
  reattach(id: string, anchor: MarkdownAnchor): void {
    this.update(id, { anchor, sendOriginal: false });
  }

  remove(id: string): void {
    this.review.comments = this.review.comments.filter((comment) => comment.id !== id);
    this.save();
  }

  setInstruction(instruction: string): void {
    this.review.instruction = instruction;
    this.save();
  }

  /** Drops what a successful send delivered, keeping anything added or changed meanwhile. */
  clearSubmitted(submitted: MarkdownReview): void {
    this.review.comments = this.review.comments.filter(
      (comment) =>
        !submitted.comments.some((sent) => JSON.stringify(sent) === JSON.stringify($state.snapshot(comment))),
    );
    if (this.review.instruction === submitted.instruction) this.review.instruction = "";
    this.save();
  }
}
