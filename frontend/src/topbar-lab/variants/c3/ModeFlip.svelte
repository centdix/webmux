<script lang="ts">
  import type { AgentMode } from "../../../lib/types";
  import Icon from "../../Icon.svelte";

  /** One small button: shows the current mode, a click flips to the other. */
  let {
    mode,
    mobile = false,
    onflip,
  }: { mode: AgentMode; mobile?: boolean; onflip: (next: AgentMode) => void } = $props();
  let next = $derived<AgentMode>(mode === "chat" ? "terminal" : "chat");
</script>

<button
  type="button"
  class="relative inline-flex shrink-0 items-center justify-center rounded-lg border border-edge text-primary transition-colors hover:bg-hover {mobile
    ? 'h-9 w-9'
    : 'h-7 w-7'}"
  title="Switch to {next}"
  aria-label="Switch to {next}"
  onclick={() => onflip(next)}
>
  <Icon name={mode === "chat" ? "chat" : "terminal"} size={mobile ? 16 : 14} />
  <span
    class="absolute -right-1 -bottom-1 inline-flex h-3.5 w-3.5 items-center justify-center rounded-full border border-edge bg-topbar text-muted"
  >
    <svg
      width="8"
      height="8"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="3"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M7 4 3 8l4 4" /><path d="M3 8h14" /><path d="m17 20 4-4-4-4" /><path d="M21 16H7" />
    </svg>
  </span>
</button>
