<script lang="ts">
  import Icon from "../../Icon.svelte";
  import type { AgentMode } from "../../../lib/types";

  /** Chat / Terminal as two icons; the active one sits on a tinted pill. */
  let { mode, mobile, onswitch }: { mode: AgentMode; mobile: boolean; onswitch: (mode: AgentMode) => void } = $props();
</script>

<div class="inline-flex shrink-0 items-center rounded-lg bg-hover/60 p-0.5" role="group" aria-label="Agent mode">
  {#each ["chat", "terminal"] as const as option (option)}
    <button
      type="button"
      class="inline-flex items-center justify-center rounded-md transition-colors duration-150 {mobile
        ? 'h-8 w-9'
        : 'h-[22px] w-7'} {mode === option ? 'bg-accent/20 text-accent' : 'text-muted hover:text-primary'}"
      aria-pressed={mode === option}
      aria-label={option === "chat" ? "Chat" : "Terminal"}
      title={option === "chat" ? "Drive the agent from the web chat" : "Drive the agent from the terminal"}
      onclick={() => onswitch(option)}
    >
      <Icon name={option === "chat" ? "chat" : "terminal"} size={mobile ? 15 : 13} />
    </button>
  {/each}
</div>
