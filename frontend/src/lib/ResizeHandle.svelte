<script lang="ts">
  import { clampWidth } from "./utils";

  const KEYBOARD_STEP = 10;

  /** A vertical bar resizing the column beside it, by pointer or arrow keys.
   *  `direction` 1 widens the column when dragged right (column on the left),
   *  -1 when dragged left (column on the right). */
  let {
    width = $bindable(),
    min,
    max,
    direction,
    label,
    oncommit,
  }: {
    width: number;
    min: number;
    max: number;
    direction: 1 | -1;
    label: string;
    oncommit: (width: number) => void;
  } = $props();

  let dragging = $state(false);

  function handlePointerDown(e: PointerEvent): void {
    e.preventDefault();
    dragging = true;
    document.body.classList.add("select-none");
    const startX = e.clientX;
    const startWidth = width;

    function onPointerMove(ev: PointerEvent): void {
      width = clampWidth(startWidth + direction * (ev.clientX - startX), min, max);
    }

    function onPointerUp(): void {
      dragging = false;
      document.body.classList.remove("select-none");
      oncommit(width);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    }

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const sign = e.key === "ArrowRight" ? 1 : -1;
    width = clampWidth(width + sign * direction * KEYBOARD_STEP, min, max);
    oncommit(width);
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (focusable ARIA separator used for keyboard resizing) -->
<div
  class="w-1 shrink-0 cursor-col-resize hover:bg-accent/50 transition-colors"
  class:bg-accent={dragging}
  onpointerdown={handlePointerDown}
  onkeydown={handleKeydown}
  role="separator"
  aria-label={label}
  aria-orientation="vertical"
  aria-valuenow={width}
  aria-valuemin={min}
  aria-valuemax={max}
  tabindex="0"
></div>
{#if dragging}
  <!-- Keeps iframes and the terminal from swallowing the drag's pointer events. -->
  <div class="fixed inset-0 z-50 cursor-col-resize select-none" data-testid="resize-overlay"></div>
{/if}
