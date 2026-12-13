<script lang="ts">
  /** Agent state as a single orb: breathing when working, ringed when it waits for you. */
  let { agent, waiting = false }: { agent: string; waiting?: boolean } = $props();

  let tone = $derived(
    waiting || agent === "waiting"
      ? "warning"
      : agent === "working"
        ? "success"
        : agent === "error"
          ? "danger"
          : "muted",
  );
  let label = $derived(
    waiting || agent === "waiting"
      ? "Waiting for you"
      : agent === "working"
        ? "Working"
        : agent === "error"
          ? "Error"
          : "Idle",
  );
</script>

<span class="relative inline-flex h-2.5 w-2.5 shrink-0" title={label} aria-label={label} role="img">
  {#if tone === "success" || tone === "warning"}
    <span class="orb-ping absolute inset-0 rounded-full {tone === 'success' ? 'bg-success/60' : 'bg-warning/60'}"
    ></span>
  {/if}
  <span
    class="relative inline-flex h-2.5 w-2.5 rounded-full {tone === 'success'
      ? 'bg-success'
      : tone === 'warning'
        ? 'bg-warning'
        : tone === 'danger'
          ? 'bg-danger'
          : 'border-2 border-muted/60'}"
  ></span>
</span>

<style>
  .orb-ping {
    animation: orb-ping 1.8s cubic-bezier(0, 0, 0.2, 1) infinite;
  }
  @keyframes orb-ping {
    75%,
    100% {
      transform: scale(2.2);
      opacity: 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .orb-ping {
      animation: none;
    }
  }
</style>
