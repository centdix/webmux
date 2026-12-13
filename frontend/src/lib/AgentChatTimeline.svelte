<script lang="ts">
  import type { Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import ChatIcon from "./ChatIcon.svelte";
  import type { ItemPlace, TimelineRow } from "./agent-chat-timeline";
  import type { AgentChatItem } from "./types";

  /** The transcript's rows in a reading lane: messages, work-log groups, and "Worked · N steps"
   *  folds over finished turns. Rows that arrive after the chat loaded step in. */
  let {
    rows,
    epoch,
    item,
  }: {
    rows: TimelineRow[];
    /** The chat's epoch: the history seen when it first shows does not animate. */
    epoch: string;
    item: Snippet<[AgentChatItem, ItemPlace]>;
  } = $props();

  const workPlace: ItemPlace = { stacked: false, endsReply: false };
  const openFolds = new SvelteSet<string>();

  let baseline: { epoch: string; seq: number } | null = null;
  let loadedUpTo = $derived.by(() => {
    if (baseline?.epoch !== epoch) baseline = { epoch, seq: rows.at(-1)?.seq ?? -1 };
    return baseline.seq;
  });

  function toggleFold(key: string): void {
    if (openFolds.has(key)) openFolds.delete(key);
    else openFolds.add(key);
  }
</script>

{#each rows as row, index (row.key)}
  {#if row.kind === "fold"}
    {@const open = openFolds.has(row.key)}
    <button
      type="button"
      class="group/fold flex min-h-6 cursor-pointer items-center gap-1 self-start px-1 text-sm text-muted tabular-nums transition-colors hover:text-primary {row.seq >
      loadedUpTo
        ? 'animate-step-in'
        : ''}"
      aria-expanded={open}
      onclick={() => toggleFold(row.key)}
    >
      Worked · {row.steps}
      {row.steps === 1 ? "step" : "steps"}
      <ChatIcon name="chevron" size={14} class="transition-transform duration-200 {open ? 'rotate-90' : ''}" />
    </button>
  {:else if row.kind === "work"}
    {#if row.fold === null || openFolds.has(row.fold)}
      <div class="flex min-w-0 flex-col {row.fold !== null ? 'animate-step-in' : ''}">
        {#each row.items as work (work.id)}
          <div class="min-w-0 {work.seq > loadedUpTo ? 'animate-step-in' : ''}">{@render item(work, workPlace)}</div>
        {/each}
      </div>
    {/if}
  {:else}
    <div
      class="min-w-0 {index > 0 && row.item.type === 'user_message' && !row.place.stacked ? 'pt-4' : ''} {row.seq >
      loadedUpTo
        ? 'animate-step-in'
        : ''}"
    >
      {@render item(row.item, row.place)}
    </div>
  {/if}
{/each}
