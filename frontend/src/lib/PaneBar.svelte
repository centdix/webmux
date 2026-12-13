<script lang="ts">
  let {
    activePane,
    panes,
    onselect,
    onselectchat,
    chatActive = false,
  }: {
    activePane: number;
    panes: { index: number; label: string }[];
    onselect: (pane: number) => void;
    /** Given, a "Chat" tab leads the bar. */
    onselectchat?: () => void;
    chatActive?: boolean;
  } = $props();
</script>

{#snippet tab(label: string, active: boolean, onclick: () => void)}
  <button
    type="button"
    class="flex-1 py-3 text-sm font-medium cursor-pointer border-none bg-transparent {active
      ? 'text-accent pane-active'
      : 'text-muted'}"
    aria-pressed={active}
    {onclick}
  >
    {label}
  </button>
{/snippet}

<nav class="flex items-stretch bg-topbar border-t border-edge pane-bar">
  {#if onselectchat}
    {@render tab("Chat", chatActive, onselectchat)}
  {/if}
  {#each panes as p (p.index)}
    {@render tab(p.label, !chatActive && activePane === p.index, () => onselect(p.index))}
  {/each}
</nav>

<style>
  .pane-bar {
    padding-bottom: env(safe-area-inset-bottom, 0px);
  }
  .pane-active {
    box-shadow: inset 0 2px 0 0 var(--color-accent);
  }
</style>
