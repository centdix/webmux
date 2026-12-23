<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLButtonAttributes } from "svelte/elements";

  /** A small borderless button showing a setting's value. With `popup`, it opens a menu. */
  let {
    popup,
    open = false,
    chevron = popup !== undefined,
    class: extraClass = "",
    children,
    ...rest
  }: HTMLButtonAttributes & {
    popup?: "menu" | "dialog";
    open?: boolean;
    chevron?: boolean;
    children: Snippet;
  } = $props();
</script>

<button
  type="button"
  class="flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-primary/70 transition duration-150 enabled:hover:bg-hover enabled:hover:text-primary enabled:active:scale-[0.97] {open
    ? 'bg-hover text-primary'
    : ''} {extraClass}"
  aria-haspopup={popup}
  aria-expanded={popup ? open : undefined}
  {...rest}
>
  {@render children()}
  {#if chevron}
    <svg
      aria-hidden="true"
      class="shrink-0 opacity-60"
      width="10"
      height="10"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"><path d="m3 4.5 3 3 3-3" /></svg
    >
  {/if}
</button>
