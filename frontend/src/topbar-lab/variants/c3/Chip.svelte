<script lang="ts">
  import type { Snippet } from "svelte";

  /** Soft tinted pill button; the tint carries the status. */
  let {
    tint,
    title,
    mobile = false,
    onclick,
    children,
  }: { tint: string; title: string; mobile?: boolean; onclick: () => void; children: Snippet } = $props();
</script>

<button
  type="button"
  class="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium whitespace-nowrap transition-[filter,background-color] hover:brightness-125 {mobile
    ? 'h-8'
    : 'h-7'} {tint}"
  {title}
  {onclick}
>
  {@render children()}
</button>
