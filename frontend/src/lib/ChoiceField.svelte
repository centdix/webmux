<script lang="ts">
  import ChoiceOption from "./ChoiceOption.svelte";

  /** One question of a card: its header, its prompt, the options to pick and, when `oncustom`
   *  is given, a free-text answer. `shortcuts` holds each option's key hint, if any. */
  let {
    header = null,
    prompt = null,
    options,
    selected,
    multiple = false,
    shortcuts = [],
    disabled = false,
    ontoggle,
    custom = "",
    customPlaceholder = "Custom answer…",
    oncustom,
    oncustomkeydown,
  }: {
    header?: string | null;
    prompt?: string | null;
    options: Array<{ value: string; label: string; description?: string | null }>;
    selected: string[];
    multiple?: boolean;
    shortcuts?: Array<string | null>;
    disabled?: boolean;
    ontoggle: (value: string) => void;
    custom?: string;
    customPlaceholder?: string;
    oncustom?: (value: string) => void;
    oncustomkeydown?: (event: KeyboardEvent) => void;
  } = $props();
</script>

<div class="flex min-w-0 flex-col gap-1.5">
  {#if header}
    <div class="text-3xs uppercase tracking-[0.12em] text-muted">{header}</div>
  {/if}
  {#if prompt}
    <div class="text-sm text-primary">{prompt}</div>
  {/if}
  {#if options.length > 0}
    <div class="-mx-2 flex flex-col">
      {#each options as option, index (option.value)}
        <ChoiceOption
          label={option.label}
          description={option.description}
          selected={selected.includes(option.value)}
          {multiple}
          shortcut={shortcuts[index] ?? null}
          {disabled}
          onclick={() => ontoggle(option.value)}
        />
      {/each}
    </div>
  {/if}
  {#if oncustom}
    <input
      type="text"
      class="w-full rounded-lg border border-edge bg-surface px-3 py-1.5 text-xs text-primary outline-none transition placeholder:text-muted/70 focus:border-accent disabled:cursor-not-allowed disabled:opacity-60"
      placeholder={customPlaceholder}
      value={custom}
      oninput={(event) => oncustom(event.currentTarget.value)}
      onkeydown={oncustomkeydown}
      {disabled}
    />
  {/if}
</div>
