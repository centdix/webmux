<script lang="ts">
  /** One answer a card offers: a label, an optional description, selected or not. */
  let {
    label,
    description = null,
    selected = false,
    disabled = false,
    onclick,
  }: {
    label: string;
    description?: string | null;
    selected?: boolean;
    disabled?: boolean;
    onclick: () => void;
  } = $props();
</script>

<button
  type="button"
  class={`min-w-0 max-w-full rounded-md border px-3 py-1.5 text-left transition disabled:cursor-not-allowed disabled:opacity-60 ${
    selected ? "border-accent bg-accent text-white" : "border-edge bg-surface text-primary enabled:hover:bg-hover"
  }`}
  aria-pressed={selected}
  {disabled}
  {onclick}
>
  <span class="block break-words font-medium">{label}</span>
  {#if description}
    <span class={`mt-0.5 block break-words text-[10px] ${selected ? "text-white/80" : "text-muted"}`}>
      {description}
    </span>
  {/if}
</button>
