<script lang="ts">
  /** A settled permission or question in the transcript, on one line: "Allowed · Edit math.ts". */
  let {
    outcome,
    title,
    detail = "",
    positive,
  }: {
    outcome: string;
    title: string;
    /** The answer given, when there is one to show. */
    detail?: string;
    positive: boolean;
  } = $props();
</script>

<div class="flex min-w-0 max-w-full items-center gap-1.5 self-start text-xs text-muted animate-step-in">
  <svg
    aria-hidden="true"
    class="shrink-0 {positive ? 'text-success' : 'text-muted'}"
    width="12"
    height="12"
    viewBox="0 0 12 12"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
  >
    {#if positive}
      <path d="m2.5 6.5 2.5 2.5 4.5-5" />
    {:else}
      <path d="m3 3 6 6M9 3 3 9" />
    {/if}
  </svg>
  <span class="shrink-0 text-primary/80">{outcome}</span>
  <span aria-hidden="true">·</span>
  <span class="min-w-0 truncate" {title}>{title}</span>
  {#if detail}
    <span aria-hidden="true">·</span>
    <span class="min-w-0 shrink-[2] truncate text-primary/70" title={detail}>{detail}</span>
  {/if}
</div>
