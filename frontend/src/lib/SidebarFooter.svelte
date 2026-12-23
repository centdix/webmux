<script lang="ts">
  import IconBtn from "./IconBtn.svelte";
  import ContextMenu from "./ContextMenu.svelte";

  let {
    showShortcuts,
    onaddproject,
    onsettings,
  }: {
    /** Offer the keyboard shortcuts (desktop). */
    showShortcuts: boolean;
    onaddproject: () => void;
    onsettings: () => void;
  } = $props();

  const SHORTCUTS: Array<[string, string]> = [
    ["Switch worktree", "Cmd+Up/Down"],
    ["Switch project", "Cmd+Shift+Up/Down"],
    ["New worktree", "Cmd+K"],
    ["Remove worktree", "Cmd+D"],
    ["Open a closed worktree", "Cmd+Enter"],
  ];

  let shortcutsAt = $state<{ x: number; y: number; trigger: HTMLElement } | null>(null);

  function toggleShortcuts(event: MouseEvent): void {
    if (shortcutsAt || !(event.currentTarget instanceof HTMLElement)) {
      shortcutsAt = null;
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    shortcutsAt = { x: rect.left, y: rect.top - 6, trigger: event.currentTarget };
  }
</script>

<div class="flex shrink-0 items-center gap-0.5 border-t border-edge px-2 py-1.5">
  <button
    type="button"
    class="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs text-muted hover:bg-hover hover:text-primary pointer-coarse:h-10"
    onclick={onaddproject}
  >
    <svg
      class="size-3.5 shrink-0"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg
    >
    <span class="truncate">Add project</span>
  </button>
  {#if showShortcuts}
    <IconBtn icon="help" label="Keyboard shortcuts" onclick={toggleShortcuts} />
  {/if}
  <IconBtn icon="gear" label="Settings" onclick={onsettings} />
</div>

{#if shortcutsAt}
  <ContextMenu
    x={shortcutsAt.x}
    y={shortcutsAt.y}
    label="Keyboard shortcuts"
    role="dialog"
    above
    trigger={shortcutsAt.trigger}
    onclose={() => (shortcutsAt = null)}
  >
    <dl class="flex flex-col gap-1 px-2 pb-1 text-[11px]">
      {#each SHORTCUTS as [action, keys] (action)}
        <div class="flex justify-between gap-4">
          <dt class="text-primary">{action}</dt>
          <dd><kbd class="text-muted">{keys}</kbd></dd>
        </div>
      {/each}
    </dl>
  </ContextMenu>
{/if}
