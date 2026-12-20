<script lang="ts">
  import { getContext, type Snippet } from "svelte";
  import { IN_MENU } from "./ContextMenu.svelte";

  let {
    href,
    external = false,
    disabled = false,
    danger = false,
    checked,
    onclick,
    children,
  }: {
    /** Renders a link instead of a button. */
    href?: string;
    /** Opens the link in a new tab. */
    external?: boolean;
    disabled?: boolean;
    danger?: boolean;
    /** One of a set of choices in a menu: whether it is the current one. */
    checked?: boolean;
    onclick?: () => void;
    children: Snippet;
  } = $props();

  const inMenu = getContext<(() => boolean) | undefined>(IN_MENU);
  let role = $derived(inMenu?.() ? (checked === undefined ? "menuitem" : "menuitemradio") : undefined);

  let className = $derived(
    `block w-full px-2 py-1.5 rounded text-left text-xs no-underline hover:bg-hover disabled:opacity-50 disabled:cursor-not-allowed ${danger ? "text-danger" : "text-primary"}`,
  );
</script>

{#if href}
  <a
    {href}
    {role}
    class={className}
    target={external ? "_blank" : undefined}
    rel={external ? "noopener" : undefined}
    {onclick}>{@render children()}</a
  >
{:else}
  <button
    type="button"
    {role}
    aria-checked={role === "menuitemradio" ? checked : undefined}
    {disabled}
    class={className}
    {onclick}>{@render children()}</button
  >
{/if}
