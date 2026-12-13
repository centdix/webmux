<script lang="ts">
  import type { Snippet } from "svelte";

  let {
    title,
    tone = "text-muted",
    mobile = false,
    onclick,
    children,
  }: { title: string; tone?: string; mobile?: boolean; onclick: () => void; children: Snippet } = $props();
</script>

<button
  type="button"
  class="-ml-1 inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 text-[11px] font-medium transition-colors hover:bg-hover {mobile
    ? 'h-8'
    : 'h-7'} {tone}"
  {title}
  aria-label={title}
  {onclick}
>
  {@render children()}
</button>
