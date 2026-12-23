<script lang="ts">
  import type { Snippet } from "svelte";
  import type { ReviewController } from "./review-controller.svelte";
  import type { MarkdownAnchor } from "./types";
  import Btn from "./Btn.svelte";
  import LinkBtn from "./LinkBtn.svelte";
  import MarkdownReviewEditor from "./MarkdownReviewEditor.svelte";
  import MarkdownReviewList from "./MarkdownReviewList.svelte";

  let {
    review,
    emptyHint,
    reattachHint,
    locationOf,
    onselect,
    actions,
  }: {
    review: ReviewController;
    emptyHint: string;
    reattachHint: (number: number) => string;
    /** Where a comment's quote is, when the quote alone doesn't say. The editor then only shows the
     *  quote if it is no longer in the document. */
    locationOf?: (anchor: MarkdownAnchor) => string;
    /** Brings a comment's passage into view. */
    onselect: (id: string) => void;
    actions?: Snippet;
  } = $props();
</script>

{#if review.editing}
  <MarkdownReviewEditor
    location={locationOf?.(review.editing.anchor)}
    quote={locationOf && review.activeSpan ? undefined : review.editing.anchor.quote}
    initialText={review.editing.text}
    isNew={review.editing.id === null}
    ontextchange={(text) => (review.editorText = text)}
    onsave={(text) => review.save(text)}
    oncancel={() => review.closeEditor()}
    ondelete={review.editing.id ? () => review.editing?.id && review.remove(review.editing.id) : undefined}
  />
{/if}

<div class="flex flex-col gap-2 border-t border-edge p-2">
  {#if review.listOpen && review.count > 0}
    <MarkdownReviewList
      entries={review.entries}
      {locationOf}
      onselect={(id) => {
        review.shownId = id;
        onselect(id);
      }}
      onedit={(id) => review.edit(id)}
      ondelete={(id) => review.remove(id)}
      onreattach={(id) => {
        review.reattachingId = id;
        review.listOpen = false;
      }}
      onsendoriginal={(id, sendOriginal) => review.session.update(id, { sendOriginal })}
    />
  {/if}
  {#if !review.session.persisted}
    <p class="m-0 text-[11px] text-warning">This browser won't save the review: it is lost when you close it.</p>
  {/if}
  {#if review.reattachingNumber}
    <p class="m-0 text-[11px] text-muted">
      {reattachHint(review.reattachingNumber)}
      <LinkBtn onclick={() => (review.reattachingId = null)}>Cancel</LinkBtn>
    </p>
  {:else if review.unresolved > 0}
    <p class="m-0 text-[11px] text-warning">
      {review.unresolved} passage{review.unresolved === 1 ? "" : "s"} changed: reattach, delete or send the original quote.
    </p>
  {/if}
  {#if review.sendError}
    <p class="m-0 text-[11px] text-danger">{review.sendError}</p>
  {/if}
  <div class="flex flex-wrap items-center gap-2">
    {@render actions?.()}
    {#if review.count === 0}
      <span class="text-[11px] text-muted">{emptyHint}</span>
    {:else}
      <Btn small aria-expanded={review.listOpen} onclick={() => review.toggleList()}
        >{review.count} comment{review.count === 1 ? "" : "s"}</Btn
      >
      <input
        type="text"
        class="flex-1 min-w-40 px-2.5 py-1 rounded-md border border-edge bg-surface text-primary text-[12px] placeholder:text-muted/50 outline-none focus:border-accent"
        placeholder="Overall instruction (optional)"
        aria-label="Overall instruction"
        value={review.session.review.instruction}
        oninput={(event: Event & { currentTarget: HTMLInputElement }) =>
          review.session.setInstruction(event.currentTarget.value)}
      />
      <Btn small variant="cta" disabled={!review.canSend} onclick={() => review.send()} title="Cmd/Ctrl+Enter"
        >{review.sending ? "Sending…" : `Send ${review.count} comment${review.count === 1 ? "" : "s"} to agent`}</Btn
      >
    {/if}
  </div>
</div>
