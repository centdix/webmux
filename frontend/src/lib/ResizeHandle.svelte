<script lang="ts">
  import { onDestroy } from "svelte";
  import { clampWidth } from "./utils";

  const KEYBOARD_STEP = 10;

  /** `direction` is 1 to grow when moving right or down, -1 to grow in the opposite direction. */
  let {
    size = $bindable(),
    axis = "x",
    min,
    max,
    direction,
    label,
    oncommit,
  }: {
    size: number;
    axis?: "x" | "y";
    min: number;
    max: number;
    direction: 1 | -1;
    label: string;
    oncommit?: (size: number) => void;
  } = $props();

  let dragging = $state(false);
  let cleanupDrag: (() => void) | undefined;
  let verticalResize = $derived(axis === "y");
  let cursor = $derived(verticalResize ? "cursor-row-resize" : "cursor-col-resize");

  onDestroy(() => cleanupDrag?.());

  function handlePointerDown(e: PointerEvent): void {
    if (e.button !== 0 || dragging) return;
    e.preventDefault();
    dragging = true;
    document.body.classList.add("select-none");
    const position = (ev: PointerEvent) => (verticalResize ? ev.clientY : ev.clientX);
    const startPosition = position(e);
    const startSize = size;

    function onPointerMove(ev: PointerEvent): void {
      const delta = position(ev) - startPosition;
      if (ev.pointerId === e.pointerId && (delta !== 0 || size !== startSize)) {
        size = clampWidth(startSize + direction * delta, min, max);
      }
    }

    function onPointerEnd(ev: PointerEvent): void {
      if (ev.pointerId !== e.pointerId) return;
      cleanupDrag?.();
      oncommit?.(size);
    }

    cleanupDrag = () => {
      dragging = false;
      document.body.classList.remove("select-none");
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      cleanupDrag = undefined;
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
  }

  function handleKeydown(e: KeyboardEvent): void {
    const decrease = verticalResize ? "ArrowUp" : "ArrowLeft";
    const increase = verticalResize ? "ArrowDown" : "ArrowRight";
    if (e.key !== decrease && e.key !== increase) return;
    e.preventDefault();
    const sign = e.key === increase ? 1 : -1;
    size = clampWidth(size + sign * direction * KEYBOARD_STEP, min, max);
    oncommit?.(size);
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (focusable ARIA separator used for keyboard resizing) -->
<div
  class="{cursor} {verticalResize
    ? 'flex h-2 items-center justify-center pointer-coarse:h-4'
    : 'w-1'} shrink-0 touch-none hover:bg-accent/50 transition-colors"
  class:bg-accent={dragging}
  onpointerdown={handlePointerDown}
  onkeydown={handleKeydown}
  role="separator"
  aria-label={label}
  aria-orientation={verticalResize ? "horizontal" : "vertical"}
  aria-valuenow={size}
  aria-valuemin={min}
  aria-valuemax={max}
  tabindex="0"
>
  {#if verticalResize}
    <span class="h-0.5 w-8 rounded-full bg-muted/50" aria-hidden="true"></span>
  {/if}
</div>
{#if dragging}
  <!-- Keeps iframes and the terminal from swallowing the drag's pointer events. -->
  <div class="fixed inset-0 z-50 {cursor} select-none" data-testid="resize-overlay"></div>
{/if}
