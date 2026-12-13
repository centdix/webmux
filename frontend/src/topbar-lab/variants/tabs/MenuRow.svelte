<script lang="ts">
  import Icon, { type IconName } from "../../Icon.svelte";

  let {
    icon,
    label,
    hint,
    danger = false,
    mobile = false,
    onclick,
  }: {
    icon: IconName;
    label: string;
    hint?: string;
    danger?: boolean;
    mobile?: boolean;
    onclick: () => void;
  } = $props();
</script>

<button
  type="button"
  role="menuitem"
  class="flex w-full items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] transition-colors {mobile
    ? 'h-11'
    : 'h-8'} {danger ? 'text-danger hover:bg-danger/10' : 'text-primary hover:bg-hover'}"
  {onclick}
>
  <Icon name={icon} size={15} class={danger ? "" : "text-muted"} />
  <span class="flex-1 truncate">{label}</span>
  {#if hint}<span class="font-mono text-[11px] text-muted">{hint}</span>{/if}
</button>
