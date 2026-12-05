<script lang="ts">
  import { ideLabelForUrl } from "./utils";
  import { btnClass } from "./Btn.svelte";

  let { url, button = false }: { url: string; button?: boolean } = $props();

  let label = $derived(ideLabelForUrl(url));
</script>

{#if button}
  <a href={url} class="{btnClass('default', true)} no-underline" title="Open in {label}">Open in {label}</a>
{:else}
  <a
    href={url}
    class="shrink-0 text-[9px] px-1.5 py-0.5 rounded border border-accent/40 text-accent font-medium no-underline hover:opacity-80"
    title="Open in {label}">{label}</a
  >
{/if}
