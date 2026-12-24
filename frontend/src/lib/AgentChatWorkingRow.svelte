<script lang="ts">
  import { formatElapsed } from "./agent-chat-timeline";

  /** "Working for 0:42" under the transcript while a turn runs; "X is waiting for you" while
   *  the agent waits on an answer. */
  let {
    agentLabel,
    waiting,
    toolTitle,
    startedAt,
  }: {
    agentLabel: string;
    waiting: boolean;
    /** The tool call running now, if any. */
    toolTitle: string | null;
    /** When the turn started; null while its message is still being sent. */
    startedAt: string | null;
  } = $props();

  const mountedAt = Date.now();
  let now = $state(mountedAt);
  let since = $derived(startedAt === null ? mountedAt : Date.parse(startedAt));

  $effect(() => {
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });
</script>

<div
  class="flex min-h-6 min-w-0 items-center gap-2 px-1 text-sm text-muted tabular-nums"
  data-testid="agent-chat-working"
>
  <span class="size-1.5 shrink-0 animate-status-pulse rounded-full {waiting ? 'bg-warning' : 'bg-muted'}"></span>
  {#if waiting}
    <span>{agentLabel} is waiting for you</span>
  {:else}
    <span class="shrink-0">Working for {formatElapsed(now - since)}</span>
    {#if toolTitle}
      <span class="shrink-0 text-muted/50">·</span>
      <span class="min-w-0 truncate live-shine" title={toolTitle}>{toolTitle}</span>
    {/if}
  {/if}
</div>
