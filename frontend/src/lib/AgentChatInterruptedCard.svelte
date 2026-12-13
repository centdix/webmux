<script lang="ts">
  import ActionCard from "./ActionCard.svelte";
  import Btn from "./Btn.svelte";

  /** A turn cut by a server restart or an adapter crash. Continue sends a normal message. */
  let { disabled = false, oncontinue }: { disabled?: boolean; oncontinue: () => void } = $props();
</script>

{#snippet actions()}
  <Btn variant="cta" {disabled} onclick={oncontinue}>Continue</Btn>
{/snippet}

<ActionCard label="Turn interrupted" tone="muted" {actions}>
  <div class="text-sm text-muted">
    The turn was cut off: webmux restarted or the agent stopped. Nothing was resumed automatically.
  </div>
</ActionCard>
