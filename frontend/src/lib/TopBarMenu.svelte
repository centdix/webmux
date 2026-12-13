<script lang="ts">
  import type { Snippet } from "svelte";
  import TopBarButton from "./TopBarButton.svelte";

  let {
    title,
    badge = null,
    mobile = false,
    open = $bindable(false),
    onopen,
    class: extraClass = "",
    icon,
    children,
  }: {
    title: string;
    badge?: { text: string; class: string } | null;
    mobile?: boolean;
    open?: boolean;
    onopen?: () => void;
    class?: string;
    icon: Snippet;
    children: Snippet;
  } = $props();

  let container: HTMLDivElement;

  function toggle(): void {
    open = !open;
    if (open) onopen?.();
  }

  // Capture phase: runs before the toggle re-renders the button (the unread badge
  // disappears on open), which would otherwise detach `e.target` and read as outside.
  function handleWindowClick(e: MouseEvent): void {
    if (open && e.target instanceof Node && !container.contains(e.target)) open = false;
  }
</script>

<div bind:this={container} class="relative {extraClass}">
  <TopBarButton {mobile} class="relative" {title} aria-label={title} aria-expanded={open} onclick={toggle}>
    {@render icon()}
    {#if badge}
      <span
        class="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-0.5 rounded-full text-[10px] flex items-center justify-center leading-none {badge.class}"
        >{badge.text}</span
      >
    {/if}
  </TopBarButton>

  {#if open}
    <div class="topbar-menu-dropdown">
      <div class="text-xs font-semibold text-muted px-3 py-2 border-b border-edge">{title}</div>
      {@render children()}
    </div>
  {/if}
</div>

<svelte:window onclickcapture={handleWindowClick} />

<style>
  .topbar-menu-dropdown {
    position: absolute;
    top: 100%;
    right: 0;
    margin-top: 0.25rem;
    width: 18rem;
    max-width: 90vw;
    border-radius: 0.5rem;
    border: 1px solid var(--color-edge);
    background: var(--color-topbar);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
    z-index: 50;
  }
</style>
