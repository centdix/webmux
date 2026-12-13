<script lang="ts">
  import type { AgentMode } from "../lib/types";
  import Icon from "./Icon.svelte";

  /** Static stand-in for AgentModeToggle (the real one calls the API). */
  let {
    mode,
    style = "segmented",
    onswitch,
  }: { mode: AgentMode; style?: "segmented" | "icons" | "toggle"; onswitch: (mode: AgentMode) => void } = $props();
  const other = $derived(mode === "chat" ? "terminal" : "chat");
</script>

{#if style === "toggle"}
  <button
    type="button"
    class="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-edge px-2 text-[11px] font-medium text-primary hover:bg-hover"
    title="Switch to {other}"
    onclick={() => onswitch(other)}
  >
    <Icon name={mode === "chat" ? "chat" : "terminal"} size={13} />
    {mode === "chat" ? "Chat" : "Terminal"}
  </button>
{:else}
  <div class="flex shrink-0 rounded-md border border-edge p-0.5" role="group" aria-label="Agent mode">
    {#each ["chat", "terminal"] as const as option (option)}
      <button
        type="button"
        class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium {mode === option
          ? 'bg-accent text-white'
          : 'text-muted hover:bg-hover hover:text-primary'}"
        aria-pressed={mode === option}
        title={option === "chat" ? "Chat" : "Terminal"}
        onclick={() => onswitch(option)}
      >
        <Icon name={option === "chat" ? "chat" : "terminal"} size={12} />
        {#if style === "segmented"}{option === "chat" ? "Chat" : "Terminal"}{/if}
      </button>
    {/each}
  </div>
{/if}
