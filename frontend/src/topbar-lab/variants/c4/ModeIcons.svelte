<script lang="ts">
  import Icon from "../../Icon.svelte";
  import type { AgentMode } from "../../../lib/types";

  /** Chat / Terminal as two icons in one tiny pill; the active one is tinted. */
  let {
    mode,
    mobile = false,
    onswitch,
  }: { mode: AgentMode; mobile?: boolean; onswitch: (mode: AgentMode) => void } = $props();
</script>

<div class="flex shrink-0 items-center rounded-md bg-hover/70 p-0.5" role="group" aria-label="Agent mode">
  {#each ["chat", "terminal"] as const as option (option)}
    <button
      type="button"
      class="inline-flex items-center justify-center rounded transition-colors {mobile
        ? 'h-8 w-8'
        : 'h-5 w-6'} {mode === option ? 'bg-accent/20 text-accent' : 'text-muted hover:text-primary'}"
      aria-pressed={mode === option}
      title={option === "chat" ? "Drive the agent from the chat" : "Drive the agent from the terminal"}
      onclick={() => onswitch(option)}
    >
      <Icon name={option} size={mobile ? 15 : 13} />
    </button>
  {/each}
</div>
