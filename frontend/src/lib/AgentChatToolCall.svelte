<script lang="ts">
  import AgentChatToolContent from "./AgentChatToolContent.svelte";
  import AgentChatWorkRow from "./AgentChatWorkRow.svelte";
  import { formatRawValue } from "./agent-chat";
  import { isLiveTool, toolIcon } from "./agent-chat-timeline";
  import type { AgentChatItem } from "./types";

  /** A tool call as one work-log line. With no content to show (an unknown tool, most often), its
   *  raw input and output. A failed call opens by itself. */
  let { item }: { item: Extract<AgentChatItem, { type: "tool_call" }> } = $props();

  /** The user's own toggle; until then, open while failed. */
  let userOpen = $state<boolean | null>(null);
  let open = $derived(userOpen ?? item.status === "failed");
  let rawInput = $derived(formatRawValue(item.rawInput));
  let rawOutput = $derived(formatRawValue(item.rawOutput));
</script>

{#snippet raw(label: string, text: string)}
  <div class="min-w-0">
    <div class="mb-0.5 text-3xs tracking-wide text-muted/70 uppercase">{label}</div>
    <pre class="tool-output">{text}</pre>
  </div>
{/snippet}

<AgentChatWorkRow
  bind:open={() => open, (value) => (userOpen = value)}
  icon={toolIcon(item.kind)}
  label={item.title}
  mono={item.kind === "execute"}
  live={isLiveTool(item)}
  failed={item.status === "failed" || item.status === "interrupted"}
>
  {#if item.locations.length > 0}
    <div class="flex flex-col font-mono text-3xs text-muted/80">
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
      <div class="text-xs text-muted">No details.</div>
    {/if}
  {/if}
</AgentChatWorkRow>
