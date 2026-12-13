<script lang="ts">
  import Icon from "../../Icon.svelte";
  import type { AgentMode } from "../../../lib/types";

  /** iOS-style switch: the knob carries the current mode's icon, the other one sits faint in the track. */
  let { mode, onswitch }: { mode: AgentMode; onswitch: (mode: AgentMode) => void } = $props();

  let terminal = $derived(mode === "terminal");
  let next = $derived<AgentMode>(terminal ? "chat" : "terminal");
</script>

<button
  type="button"
  role="switch"
  aria-checked={terminal}
  aria-label="Terminal mode"
  title="{terminal ? 'Terminal' : 'Chat'} — switch to {next}"
  class="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-edge bg-surface transition-colors hover:border-muted/60"
  onclick={() => onswitch(next)}
>
  <span class="absolute left-1.5 text-muted/50"><Icon name="chat" size={11} /></span>
  <span class="absolute right-1.5 text-muted/50"><Icon name="terminal" size={11} /></span>
  <span
    class="relative z-10 inline-flex h-5 w-5 items-center justify-center rounded-full bg-accent text-white shadow-sm transition-transform duration-200 ease-out {terminal
      ? 'translate-x-[21px]'
      : 'translate-x-px'}"
  >
    <Icon name={terminal ? "terminal" : "chat"} size={11} />
  </span>
</button>
