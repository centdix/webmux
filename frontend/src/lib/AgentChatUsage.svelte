<script lang="ts">
  import { usageSummary } from "./agent-chat-composer";
  import type { AgentChatUsage } from "./types";

  /** The context filled and the session cost the adapter last reported. */
  let { usage }: { usage: AgentChatUsage } = $props();

  let summary = $derived(usageSummary(usage));
  const levelClass = { normal: "text-muted", warning: "text-warning", danger: "text-danger" } as const;
</script>

<div
  class="flex shrink-0 items-center gap-1.5 px-1 text-xs tabular-nums text-muted"
  title={summary.title}
  data-testid="agent-chat-usage"
>
  <span class={levelClass[summary.level]}>{summary.context}</span>
  {#if summary.cost}
    <span aria-hidden="true">·</span>
    <span>{summary.cost}</span>
  {/if}
</div>
