<script module lang="ts">
  /** Context a `menu` sets: its MenuItems take the `menuitem` role. */
  export const IN_MENU = Symbol("in-menu");
</script>

<script lang="ts">
  import { setContext, type Snippet } from "svelte";
  import { dismissible } from "./dismissible";

  let {
    x,
    y,
    label,
    role = "menu",
    above = false,
    wide = false,
    inBody = false,
    trigger = null,
    onclose,
    children,
  }: {
    /** Viewport point the menu opens at (kept inside the viewport). */
    x: number;
    y: number;
    /** Shown on top and as the menu's name. */
    label: string;
    role?: "menu" | "dialog";
    /** Opens upward: `y` is the menu's bottom edge. */
    above?: boolean;
    /** For content wider than a list of actions. */
    wide?: boolean;
    /** Rendered in the page's body, for a trigger inside an element that clips or masks its content. */
    inBody?: boolean;
    /** What opened it: focus goes back to it when the menu closes from inside,
     *  and clicks on it are left to its own handler (to toggle the menu). */
    trigger?: HTMLElement | null;
    /** Called with the click or key press that dismissed the menu. */
    onclose: (event: Event) => void;
    children: Snippet;
  } = $props();

  setContext(IN_MENU, () => role === "menu");

  const MARGIN = 4;
  const MIN_HEIGHT = 96;
  let left = $state(0);
  let top = $state(0);

  function moveToBody(node: HTMLElement): (() => void) | void {
    if (!inBody) return;
    document.body.append(node);
    return () => node.remove();
  }

  function place(node: HTMLElement): () => void {
    function clamp(): void {
      const room = above ? y - MARGIN : window.innerHeight - 2 * MARGIN;
      node.style.maxHeight = `${Math.max(MIN_HEIGHT, room)}px`;
      const rect = node.getBoundingClientRect();
      left = Math.max(MARGIN, Math.min(x, window.innerWidth - rect.width - MARGIN));
      const wanted = above ? y - rect.height : y;
      top = Math.max(MARGIN, Math.min(wanted, window.innerHeight - rect.height - MARGIN));
    }
    clamp();
    window.addEventListener("resize", clamp);
    // Items can load after the menu opens.
    const observer = new ResizeObserver(clamp);
    observer.observe(node);
    return () => {
      window.removeEventListener("resize", clamp);
      observer.disconnect();
    };
  }

  function menuItems(node: HTMLElement): HTMLElement[] {
    return Array.from(node.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)'));
  }

  /** Focus the first item (or field, in a dialog); closing with the focus inside (Escape, an item)
   *  gives it back to the trigger. */
  function manageFocus(node: HTMLElement): () => void {
    let focusInside = false;
    function handleFocusIn(): void {
      focusInside = true;
    }
    function handleFocusOut(event: FocusEvent): void {
      // Without a target, it can be the browser removing the focused item with the menu.
      if (event.relatedTarget instanceof Node) focusInside = node.contains(event.relatedTarget);
    }
    node.addEventListener("focusin", handleFocusIn);
    node.addEventListener("focusout", handleFocusOut);
    (menuItems(node)[0] ?? node.querySelector<HTMLElement>('input, [role="switch"]'))?.focus();
    return () => {
      node.removeEventListener("focusin", handleFocusIn);
      node.removeEventListener("focusout", handleFocusOut);
      const active = document.activeElement;
      if (focusInside && (!active || active === document.body || node.contains(active))) trigger?.focus();
    };
  }

  function handleKeydown(event: KeyboardEvent & { currentTarget: HTMLElement }): void {
    const items = menuItems(event.currentTarget);
    const index = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1;
    const next =
      event.key === "ArrowDown"
        ? items[(index + 1) % items.length]
        : event.key === "ArrowUp"
          ? items[index <= 0 ? items.length - 1 : index - 1]
          : event.key === "Home"
            ? items[0]
            : event.key === "End"
              ? items.at(-1)
              : undefined;
    if (!next) return;
    event.preventDefault();
    next.focus();
  }
</script>

<div
  class="fixed z-50 {wide
    ? 'w-80 max-w-[calc(100vw-0.5rem)]'
    : 'min-w-44 max-w-64'} animate-step-in overflow-y-auto overscroll-contain rounded-lg border border-edge surface-glass p-1 shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)]"
  style:left="{left}px"
  style:top="{top}px"
  {role}
  aria-label={label}
  tabindex="-1"
  data-popup-menu
  onkeydown={handleKeydown}
  {@attach moveToBody}
  {@attach place}
  {@attach manageFocus}
  {@attach dismissible(onclose, trigger)}
>
  <p class="truncate px-2 pt-1 pb-1.5 text-[10px] text-muted" role="presentation">{label}</p>
  {@render children()}
</div>
