<script lang="ts">
  import Icon from "../../Icon.svelte";
  import { TONE_BG, TONE_TEXT, TONE_TINT, type Surface } from "../tabs/surfaces";

  /** A surface from C, drawn as a plain button: no selected state, it just does its thing. */
  let {
    item,
    mobile,
    full = false,
    onclick,
  }: { item: Surface; mobile: boolean; full?: boolean; onclick: () => void } = $props();

  let iconOnly = $derived(item.id === "artifacts" && !full && !mobile);
</script>

<button
  type="button"
  class="group inline-flex shrink-0 items-center gap-1.5 rounded-lg text-[12.5px] font-medium text-muted transition-colors hover:bg-hover hover:text-primary {mobile
    ? 'h-9 px-2.5'
    : 'h-8 px-2'} {full ? 'w-full' : ''} {iconOnly
    ? mobile
      ? 'w-9 justify-center px-0'
      : 'w-8 justify-center px-0'
    : ''}"
  title={item.title}
  aria-label={item.title}
  {onclick}
>
  <Icon name={item.icon} size={14} class={item.iconTone ? TONE_TEXT[item.iconTone] : ""} />
  {#if !iconOnly}
    <span class="whitespace-nowrap {item.group === 'work' && item.id.startsWith('pr:') ? 'text-primary' : ''}"
      >{mobile ? item.short : item.label}</span
    >
    {#if item.meta && !mobile}<span class="font-mono text-[11px] text-muted/70">{item.meta}</span>{/if}
    {#if item.mark}
      <span
        class="h-1.5 w-1.5 rounded-full {TONE_BG[item.mark.tone]} {item.mark.pulse ? 'animate-pulse' : ''}"
        title={item.mark.title}
      ></span>
    {/if}
    {#if item.badge}
      <span
        class="inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold {TONE_TINT[
          item.badge.tone
        ]}"
        title={item.badge.title}>{item.badge.text}</span
      >
    {/if}
    {#if item.id.startsWith("pr:") || item.id.startsWith("svc:")}
      <Icon name="external" size={11} class="text-muted/60 opacity-0 transition-opacity group-hover:opacity-100" />
    {/if}
  {/if}
</button>
