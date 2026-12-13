<script lang="ts">
  import { tick } from "svelte";
  import SurfaceTab from "./SurfaceTab.svelte";
  import type { Surface } from "./surfaces";

  let {
    surfaces,
    selected,
    mobile,
    onselect,
  }: {
    surfaces: Surface[];
    selected: string;
    mobile: boolean;
    onselect: (surface: Surface) => void;
  } = $props();

  let els = $state<Record<string, HTMLButtonElement | undefined>>({});
  let scroller = $state<HTMLDivElement>();
  let indicator = $state<{ left: number; width: number } | null>(null);
  let animate = $state(false);
  let fadeStart = $state(false);
  let fadeEnd = $state(false);

  function measure(): void {
    const el = els[selected];
    indicator = el ? { left: el.offsetLeft, width: el.offsetWidth } : null;
  }

  function updateFades(): void {
    if (!scroller) return;
    fadeStart = scroller.scrollLeft > 2;
    fadeEnd = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 2;
  }

  $effect(() => {
    void selected;
    void surfaces;
    void tick().then(() => {
      measure();
      updateFades();
      els[selected]?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: animate ? "smooth" : "auto" });
      // First placement jumps; later moves slide.
      requestAnimationFrame(() => (animate = true));
    });
  });

  let groupStarts = $derived(
    new Set(surfaces.filter((s, i) => i > 0 && surfaces[i - 1].group !== s.group).map((s) => s.id)),
  );
  let mask = $derived(
    `linear-gradient(to right, ${fadeStart ? "transparent" : "black"} 0, black 24px, black calc(100% - 24px), ${fadeEnd ? "transparent" : "black"} 100%)`,
  );
</script>

<svelte:window
  onresize={() => {
    measure();
    updateFades();
  }}
/>

<div
  bind:this={scroller}
  class="tab-scroll overflow-x-auto {mobile ? 'snap-x snap-mandatory scroll-px-3' : ''}"
  style="mask-image:{mask};-webkit-mask-image:{mask}"
  onscroll={updateFades}
>
  <div
    class="relative flex w-max items-center gap-0.5 {mobile ? 'px-2 pb-1.5' : 'px-3 pb-1.5'}"
    role="tablist"
    aria-label="Worktree surfaces"
  >
    {#if indicator}
      <!-- Soft pill behind the active tab + accent bar on the bottom edge; both slide between tabs. -->
      <span
        class="pointer-events-none absolute top-0 rounded-lg bg-hover {mobile ? 'h-10' : 'h-8'} {animate
          ? 'transition-[left,width] duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)]'
          : ''}"
        style="left:{indicator.left}px;width:{indicator.width}px"
      ></span>
      <span
        class="pointer-events-none absolute bottom-0 h-0.5 rounded-full bg-accent {animate
          ? 'transition-[left,width] duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)]'
          : ''}"
        style="left:{indicator.left + 10}px;width:{Math.max(indicator.width - 20, 8)}px"
      ></span>
    {/if}
    {#each surfaces as surface (surface.id)}
      {#if groupStarts.has(surface.id)}
        <span class="mx-1.5 h-4 w-px shrink-0 bg-edge" aria-hidden="true"></span>
      {/if}
      <SurfaceTab
        {surface}
        {mobile}
        active={surface.id === selected}
        bind:el={els[surface.id]}
        onselect={() => onselect(surface)}
      />
    {/each}
  </div>
</div>

<style>
  .tab-scroll {
    scrollbar-width: none;
  }
  .tab-scroll::-webkit-scrollbar {
    display: none;
  }
</style>
