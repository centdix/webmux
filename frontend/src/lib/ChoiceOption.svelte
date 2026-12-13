<script lang="ts">
  /** One answer a card offers, as a row: a radio (or a checkbox when several can be picked), a
   *  label, an optional description and keyboard shortcut hint. */
  let {
    label,
    description = null,
    selected = false,
    multiple = false,
    shortcut = null,
    disabled = false,
    onclick,
  }: {
    label: string;
    description?: string | null;
    selected?: boolean;
    multiple?: boolean;
    shortcut?: string | null;
    disabled?: boolean;
    onclick: () => void;
  } = $props();
</script>

<button
  type="button"
  class="group flex w-full min-w-0 items-start gap-2.5 rounded-md py-1.5 ps-2 pe-2 text-left transition-colors enabled:hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60"
  role={multiple ? "checkbox" : "radio"}
  aria-checked={selected}
  {disabled}
  {onclick}
>
  <span
    aria-hidden="true"
    class="mt-0.5 flex size-4 shrink-0 items-center justify-center border transition-colors {multiple
      ? 'rounded'
      : 'rounded-full'} {selected
      ? 'border-accent bg-accent'
      : 'border-edge bg-surface group-enabled:group-hover:border-muted'}"
  >
    {#if selected}
      {#if multiple}
        <svg
          width="10"
          height="10"
          viewBox="0 0 12 12"
          fill="none"
          stroke="white"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"><path d="m2.5 6.5 2.5 2.5 4.5-5" /></svg
        >
      {:else}
        <span class="size-1.5 rounded-full bg-white"></span>
      {/if}
    {/if}
  </span>
  <span class="min-w-0 flex-1">
    <span class="block break-words text-sm font-medium text-primary">{label}</span>
    {#if description}
      <span class="mt-0.5 block break-words text-2xs text-muted">{description}</span>
    {/if}
  </span>
  {#if shortcut}
    <kbd aria-hidden="true" class="mt-0.5 hidden shrink-0 md:inline font-mono text-3xs text-muted/80">{shortcut}</kbd>
  {/if}
</button>
