<script lang="ts">
  import AgentChatToolContent from "./AgentChatToolContent.svelte";
  import { formatRawValue } from "./agent-chat";
  import type { AgentChatItem } from "./types";

  /** A tool call. With no content to show (an unknown tool, most often), its raw input and output. */
  let { item }: { item: Extract<AgentChatItem, { type: "tool_call" }> } = $props();

  const statusLabels = {
    pending: "Pending",
    in_progress: "Running",
    completed: "Done",
    failed: "Failed",
    interrupted: "Interrupted",
  };

  let failed = $derived(item.status === "failed" || item.status === "interrupted");
  let rawInput = $derived(formatRawValue(item.rawInput));
  let rawOutput = $derived(formatRawValue(item.rawOutput));
</script>

{#snippet raw(label: string, text: string)}
  <div class="min-w-0">
    <div class="mb-1 text-[10px] uppercase tracking-[0.12em] text-muted">{label}</div>
    <pre
      class="max-h-[18rem] overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-primary">{text}</pre>
  </div>
{/snippet}

<details
  class="group self-start max-w-[94%] min-w-0 rounded-md border text-xs {failed
    ? 'border-danger/30 bg-danger/10'
    : 'border-edge/70 bg-topbar/40'} text-primary"
  open={item.status === "failed"}
>
  <summary class="flex cursor-pointer items-center gap-2 px-3 py-2 text-muted">
    {#if item.status === "in_progress" || item.status === "pending"}
      <span class="spinner shrink-0"></span>
    {/if}
    <span class="shrink-0 text-[10px] uppercase tracking-[0.12em]">
      {statusLabels[item.status]} · {item.name ?? item.kind}
    </span>
    <span class="min-w-0 truncate font-mono text-[11px] text-primary/85" title={item.title}>{item.title}</span>
  </summary>

  <div class="flex flex-col gap-2 border-t border-edge/60 px-3 py-2">
    {#if item.locations.length > 0}
      <div class="flex flex-col gap-0.5 font-mono text-[10px] text-muted">
        {#each item.locations as location, index (index)}
          <span class="truncate" title={location.path}
            >{location.path}{location.line !== null ? `:${location.line}` : ""}</span
          >
        {/each}
      </div>
    {/if}
    {#if item.content.length > 0}
      <AgentChatToolContent content={item.content} />
    {:else}
      {#if rawInput !== null}
        {@render raw("Input", rawInput)}
      {/if}
      {#if rawOutput !== null}
        {@render raw("Output", rawOutput)}
      {/if}
      {#if rawInput === null && rawOutput === null}
        <div class="text-muted">No details.</div>
      {/if}
    {/if}
  </div>
</details>
