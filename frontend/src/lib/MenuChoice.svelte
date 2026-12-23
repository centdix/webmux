<script lang="ts">
  import type { Snippet } from "svelte";
  import MenuItem from "./MenuItem.svelte";

  /** A menu item with a tick when it is the current choice. */
  let {
    checked,
    multiple = false,
    disabled = false,
    description = null,
    onclick,
    children,
  }: {
    checked: boolean;
    /** Several of the choices can be ticked at once. */
    multiple?: boolean;
    disabled?: boolean;
    description?: string | null;
    onclick: () => void;
    children: Snippet;
  } = $props();
</script>

<MenuItem {checked} {multiple} {disabled} {onclick}>
  <span class="flex items-start gap-2">
    <svg
      aria-hidden="true"
      class="mt-0.5 shrink-0 text-accent {checked ? '' : 'invisible'}"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"><path d="m2.5 6.5 2.5 2.5 4.5-5" /></svg
    >
    <span class="min-w-0">
      <span class="block">{@render children()}</span>
      {#if description}
        <span class="mt-0.5 block text-2xs text-muted">{description}</span>
      {/if}
    </span>
  </span>
</MenuItem>
