<script lang="ts">
  import ContextMenu from "./ContextMenu.svelte";
  import MenuItem from "./MenuItem.svelte";
  import PrMark from "./PrMark.svelte";
  import type { PrStack } from "./types";
  import { ciStatusDotClass, isApprovedPr } from "./utils";

  /** The PRs of a gh stack, top layer first; `current` is the worktree's own PR. */
  let {
    stack,
    current,
    x,
    y,
    trigger,
    onclose,
  }: {
    stack: PrStack;
    current: number;
    x: number;
    y: number;
    trigger: HTMLElement;
    onclose: () => void;
  } = $props();

  let layers = $derived([...stack.layers].reverse());
</script>

<ContextMenu {x} {y} {trigger} label="Stack #{stack.number}" inBody {onclose}>
  {#each layers as layer (layer.number)}
    {@const isCurrent = layer.number === current}
    <MenuItem href={layer.url} external onclick={onclose}>
      <span
        class="-mx-2 -my-1.5 flex min-w-0 items-center gap-2 rounded px-2 py-1.5 {isCurrent
          ? 'bg-active'
          : ''} {layer.state === 'merged' ? 'opacity-60' : ''}"
        aria-current={isCurrent ? "true" : undefined}
      >
        <PrMark pr={layer} />
        <span class="w-9 shrink-0 font-semibold">#{layer.number}</span>
        <span class="min-w-0 flex-1 truncate font-mono text-[11px] {isCurrent ? 'text-primary' : 'text-muted'}"
          >{layer.branch}</span
        >
        {#if layer.state === "open" && layer.ciStatus !== "none"}
          <span
            class="h-[7px] w-[7px] shrink-0 rounded-full {ciStatusDotClass(layer.ciStatus)}"
            title="CI {layer.ciStatus}"
          ></span>
        {/if}
        {#if isApprovedPr(layer)}
          <svg
            class="shrink-0 text-success"
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            role="img"
            aria-label="Approved"
          >
            <path d="M20 6 9 17l-5-5" />
          </svg>
        {/if}
      </span>
    </MenuItem>
  {/each}
</ContextMenu>
