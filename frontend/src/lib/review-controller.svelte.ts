import { onDestroy } from "svelte";
import { sendWorktreePrompt } from "./api";
import { orderReviewEntries, type TextSpan } from "./markdown-review";
import { MarkdownReviewSession } from "./markdown-review-session.svelte";
import { markdownReviewStorageKey, unsavedDrafts, type MarkdownReviewTarget } from "./markdown-review-storage";
import { getToastController } from "./toast-context";
import type { MarkdownAnchor, MarkdownReviewEntry, ReviewDraft } from "./types";
import { errorMessage, isSubmitShortcut } from "./utils";

interface ReviewControllerOptions {
  target: MarkdownReviewTarget;
  /** Where an anchor is in the document on screen; null when it can't be found. */
  locate: (anchor: MarkdownAnchor) => TextSpan | null;
  /** The message to send for these comments. */
  format: (instruction: string, entries: MarkdownReviewEntry[]) => string;
  oneditorclose: () => void;
}

/** State and actions of a review, whatever the document looks like. Create it while a component
 *  initializes. */
export class ReviewController {
  readonly session: MarkdownReviewSession;
  editing = $state.raw<ReviewDraft | null>(null);
  /** What the editor holds now; `editing.text` is what it opened with. */
  editorText = "";
  shownId = $state<string | null>(null);
  reattachingId = $state<string | null>(null);
  listOpen = $state(false);
  sending = $state(false);
  sendError = $state("");

  private readonly options: ReviewControllerOptions;
  private readonly toast = getToastController();

  spans = $derived.by(
    () => new Map(this.session.review.comments.map((comment) => [comment.id, this.options.locate(comment.anchor)])),
  );
  entries = $derived.by(() => orderReviewEntries(this.session.review.comments, this.spans));
  count = $derived.by(() => this.entries.length);
  // Located afresh: the document may have changed since the editor opened.
  activeSpan = $derived.by(() => {
    if (this.editing) return this.options.locate(this.editing.anchor);
    return this.shownId ? (this.spans.get(this.shownId) ?? null) : null;
  });
  unresolved = $derived.by(() => this.entries.filter((entry) => entry.changed && !entry.comment.sendOriginal).length);
  reattachingNumber = $derived.by(() => this.entries.find((entry) => entry.comment.id === this.reattachingId)?.number);
  canSend = $derived.by(() => this.count > 0 && !this.editing && !this.sending && this.unresolved === 0);

  constructor(options: ReviewControllerOptions) {
    this.options = options;
    this.session = new MarkdownReviewSession(options.target);
    const key = markdownReviewStorageKey(options.target);
    const unsaved = unsavedDrafts.get(key);
    if (unsaved) this.openEditor(unsaved);
    onDestroy(() => {
      if (this.editing && this.editorText.trim()) unsavedDrafts.set(key, { ...this.editing, text: this.editorText });
      else unsavedDrafts.delete(key);
    });
  }

  private openEditor(draft: ReviewDraft): void {
    this.shownId = null;
    this.editing = draft;
    this.editorText = draft.text;
  }

  startComment(anchor: MarkdownAnchor): void {
    this.openEditor({ id: null, anchor, text: "", reattach: false });
  }

  /** Opens a comment to be saved on another passage. */
  startReattach(id: string, anchor: MarkdownAnchor): void {
    this.reattachingId = null;
    this.edit(id);
    if (this.editing) this.editing = { ...this.editing, anchor, reattach: true };
  }

  // An open editor keeps its unsaved text: it must be saved or cancelled first.
  edit(id: string): void {
    const comment = this.session.review.comments.find((candidate) => candidate.id === id);
    if (!comment || this.editing) return;
    this.openEditor({ id, anchor: comment.anchor, text: comment.text, reattach: false });
  }

  closeEditor(): void {
    this.editing = null;
    this.options.oneditorclose();
  }

  save(text: string): void {
    if (!this.editing) return;
    const { id, anchor, reattach } = this.editing;
    if (id) {
      this.session.update(id, { text });
      if (reattach) this.session.reattach(id, anchor);
    } else this.session.add(anchor, text);
    this.closeEditor();
  }

  remove(id: string): void {
    this.session.remove(id);
    if (this.editing?.id === id) this.closeEditor();
    if (this.reattachingId === id) this.reattachingId = null;
    if (this.session.review.comments.length === 0) this.listOpen = false;
  }

  openComments(ids: string[]): void {
    if (ids.length === 1) this.edit(ids[0]);
    else if (ids.length > 1) this.listOpen = true;
  }

  toggleList(): void {
    this.listOpen = !this.listOpen;
    if (!this.listOpen) this.shownId = null;
  }

  /** For the element around the document and its panel. */
  handleKeydown = (event: KeyboardEvent): void => {
    if (!isSubmitShortcut(event) || !this.canSend) return;
    event.preventDefault();
    // Holding the keys that saved a comment must not send it.
    if (!event.repeat) void this.send();
  };

  async send(): Promise<void> {
    if (!this.canSend) return;
    const submitted = $state.snapshot(this.session.review);
    const { project, worktreeId } = this.session.target;
    const text = this.options.format(submitted.instruction, this.entries);
    this.sending = true;
    this.sendError = "";
    try {
      const result = await sendWorktreePrompt(project, worktreeId, { text, mode: "queue" });
      this.session.clearSubmitted(submitted);
      this.listOpen = false;
      this.toast.success(result.delivery === "queued" ? "Queued for the agent" : "Sent to the agent");
    } catch (err: unknown) {
      this.sendError = errorMessage(err);
    } finally {
      this.sending = false;
    }
  }
}
