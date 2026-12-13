<script lang="ts">
  import Icon from "../../Icon.svelte";
  import { TONE_BG, TONE_TEXT, TONE_TINT, type Surface } from "./surfaces";

  let {
    surface,
    active,
    mobile,
    el = $bindable(),
    onselect,
  }: {
    surface: Surface;
    active: boolean;
    mobile: boolean;
    el?: HTMLButtonElement;
    onselect: () => void;
  } = $props();
</script>

<button
  bind:this={el}
  type="button"
  role="tab"
  aria-selected={active}
  title={surface.title}
  class="group relative z-10 inline-flex shrink-0 snap-start items-center gap-1.5 rounded-lg font-medium whitespace-nowrap transition-colors duration-150 {mobile
    ? 'h-10 px-3 text-[13px]'
    : 'h-8 px-2.5 text-[12.5px]'} {active ? 'text-primary' : 'text-muted hover:bg-hover/70 hover:text-primary'}"
  onclick={onselect}
>
  <span class="relative inline-flex">
    <Icon
      name={surface.icon}
      size={mobile ? 15 : 14}
      class={surface.iconTone ? TONE_TEXT[surface.iconTone] : active ? "text-accent" : ""}
    />
    {#if surface.mark}
      <span
        class="absolute -right-1 -bottom-0.5 h-[7px] w-[7px] rounded-full ring-2 ring-topbar {TONE_BG[
          surface.mark.tone
        ]} {surface.mark.pulse ? 'mark-pulse' : ''}"
        title={surface.mark.title}
      ></span>
    {/if}
  </span>
  <span
    >{mobile ? surface.short : surface.label}{#if surface.meta && !mobile}<span
        class="ml-0.5 font-mono text-[11px] text-muted">{surface.meta}</span
      >{/if}</span
  >
  {#if surface.badge}
    <span
      class="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[10px] leading-none font-semibold tabular-nums {TONE_TINT[
        surface.badge.tone
      ]}"
      title={surface.badge.title}>{surface.badge.text}</span
    >
  {/if}
</button>

<style>
  .mark-pulse {
    animation: mark-pulse 1.4s ease-in-out infinite;
  }
  @keyframes mark-pulse {
    50% {
      opacity: 0.35;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .mark-pulse {
      animation: none;
    }
  }
</style>
