<script lang="ts">
  import type { Snippet } from "svelte";

  /** Lab-only anchored dropdown: trigger snippet + panel, closes on outside click. */
  let {
    open = $bindable(false),
    align = "right",
    width = "16rem",
    class: className = "",
    trigger,
    children,
  }: {
    open?: boolean;
    align?: "left" | "right";
    width?: string;
    class?: string;
    trigger: Snippet<[() => void]>;
    children: Snippet<[() => void]>;
  } = $props();

  let container: HTMLDivElement;
  const toggle = (): void => {
    open = !open;
  };
  const close = (): void => {
    open = false;
  };

  function onWindowClick(e: MouseEvent): void {
    if (open && e.target instanceof Node && !container.contains(e.target)) open = false;
  }
</script>

<div bind:this={container} class="relative {className}">
  {@render trigger(toggle)}
  {#if open}
    <div
      class="absolute top-full z-50 mt-1 max-w-[90vw] overflow-hidden rounded-lg border border-edge bg-topbar shadow-[0_4px_12px_rgba(0,0,0,0.4)] {align ===
      'right'
        ? 'right-0'
        : 'left-0'}"
      style="width:{width}"
    >
      {@render children(close)}
    </div>
  {/if}
</div>

<svelte:window onclickcapture={onWindowClick} />
