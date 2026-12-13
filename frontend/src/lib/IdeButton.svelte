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
    class="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-edge px-1.5 text-[11.5px] font-medium text-muted no-underline transition-colors hover:bg-hover hover:text-primary"
    title="Open in {label}"
  >
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="m16 18 6-6-6-6M8 6l-6 6 6 6" />
    </svg>
    {label}
  </a>
{/if}
