<script lang="ts">
  import type { MarkerGroup } from "./markdown-review";

  let { markers, onopen }: { markers: MarkerGroup[]; onopen: (ids: string[]) => void } = $props();
</script>

{#each markers as marker (marker.ids.join())}
  <button
    type="button"
    class="absolute right-0.5 inline-flex h-5 min-w-5 cursor-pointer items-center justify-center rounded-full bg-accent px-1 text-[11px] font-semibold text-white hover:opacity-90"
    style:top="{marker.top}px"
    aria-label={marker.ids.length === 1 ? `Edit comment ${marker.numbers[0]}` : `Comments ${marker.numbers.join(", ")}`}
    onclick={() => onopen(marker.ids)}>{marker.numbers.join("·")}</button
  >
{/each}
