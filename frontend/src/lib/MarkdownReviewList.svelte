<script lang="ts">
  import type { MarkdownAnchor, MarkdownReviewEntry } from "./types";
  import Btn from "./Btn.svelte";
  import LinkBtn from "./LinkBtn.svelte";

  let {
    entries,
    locationOf,
    onselect,
    onedit,
    ondelete,
    onreattach,
    onsendoriginal,
  }: {
    /** In document order; comments whose passage changed come last. */
    entries: MarkdownReviewEntry[];
    /** Where a comment's quote is, when the quote alone doesn't say. */
    locationOf?: (anchor: MarkdownAnchor) => string;
    onselect: (id: string) => void;
    onedit: (id: string) => void;
    ondelete: (id: string) => void;
    onreattach: (id: string) => void;
    onsendoriginal: (id: string, sendOriginal: boolean) => void;
  } = $props();
</script>

<ol class="list-none m-0 p-0 flex flex-col gap-2 max-h-[40vh] overflow-y-auto" aria-label="Review comments">
  {#each entries as { comment, number, changed } (comment.id)}
    <li class="rounded-md border border-edge bg-surface p-2 text-[12px]">
      <div class="flex items-start gap-2">
        <span
          class="shrink-0 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-accent px-1 text-[11px] font-semibold text-white"
          >{number}</span
        >
        <button
          type="button"
          class="flex-1 min-w-0 text-left cursor-pointer disabled:cursor-default"
          disabled={changed}
          onclick={() => onselect(comment.id)}
          aria-label="Show passage {number}"
        >
          {#if locationOf}
            <span class="block mb-1 font-mono text-[11px] text-accent break-all">{locationOf(comment.anchor)}</span>
          {/if}
          <span class="block line-clamp-2 border-l-2 border-edge pl-2 text-muted whitespace-pre-wrap"
            >{comment.anchor.quote}</span
          >
          <span class="block mt-1 line-clamp-3 text-primary whitespace-pre-wrap">{comment.text}</span>
        </button>
      </div>
      {#if changed}
        <div class="mt-2 flex flex-col gap-1.5 rounded border border-warning/40 bg-warning/10 p-2">
          <span class="font-semibold text-warning">Passage changed</span>
          <label class="flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              class="accent-accent"
              checked={comment.sendOriginal}
              onchange={(event: Event & { currentTarget: HTMLInputElement }) =>
                onsendoriginal(comment.id, event.currentTarget.checked)}
            />
            Send the original quote (it may be outdated)
          </label>
        </div>
      {/if}
      <div class="mt-1.5 flex items-center justify-end gap-3">
        {#if changed}
          <LinkBtn onclick={() => onreattach(comment.id)}>Reattach</LinkBtn>
        {/if}
        <LinkBtn onclick={() => onedit(comment.id)}>Edit</LinkBtn>
        <Btn small variant="danger-outline" onclick={() => ondelete(comment.id)} aria-label="Delete comment {number}"
          >Delete</Btn
        >
      </div>
    </li>
  {/each}
</ol>
