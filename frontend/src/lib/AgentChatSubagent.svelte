<script lang="ts">
  import AgentChatToolCall from "./AgentChatToolCall.svelte";
  import AgentChatWorkRow from "./AgentChatWorkRow.svelte";
  import MarkdownView from "./MarkdownView.svelte";
  import { subagentPreview, subagentResult } from "./agent-chat";
  import { isLiveTool } from "./agent-chat-timeline";
  import type { AgentChatItem, AgentChatSubagent } from "./types";

  /** A tool call that launched a subagent: one work-log line (description, type, step count) with the step
   *  it runs or its result's first line under it; it unfolds on its steps and its result. */
  let {
    item,
    subagent,
    steps,
    loading,
    onexpand,
  }: {
    item: Extract<AgentChatItem, { type: "tool_call" }>;
    subagent: AgentChatSubagent;
    /** The steps the client holds; undefined until fetched or streamed. */
    steps: AgentChatItem[] | undefined;
    loading: boolean;
    /** The row was opened without its steps: fetch them. */
    onexpand: () => void;
  } = $props();

  let open = $state(false);
  let running = $derived(isLiveTool(item));
  let result = $derived(running ? null : subagentResult(item));
  let detail = $derived(running ? subagent.currentStep : subagentPreview(result));
  let meta = $derived(
    [subagent.agentType, subagent.steps > 0 ? `${subagent.steps} ${subagent.steps === 1 ? "step" : "steps"}` : null]
      .filter(Boolean)
      .join(" · "),
  );

  $effect(() => {
    if (open && steps === undefined) onexpand();
  });
</script>

<div class="min-w-0" data-testid="agent-chat-subagent">
  <AgentChatWorkRow
    bind:open
    icon="bot"
    label={item.title}
    {meta}
    live={running}
    failed={item.status === "failed" || item.status === "interrupted"}
  >
    <div
      class="flex max-h-[28rem] min-w-0 flex-col overflow-y-auto border-l border-edge/70 ps-2"
      data-testid="agent-chat-subagent-steps"
    >
      {#if !steps?.length}
        <div class="text-xs text-muted">
          {loading
            ? "Loading steps..."
            : running
              ? "No steps yet."
              : "No steps to show: a reloaded session does not bring back a subagent's steps."}
        </div>
      {/if}
      {#each steps ?? [] as step (step.id)}
        {#if step.type === "tool_call"}
          <AgentChatToolCall item={step} />
        {:else if step.type === "agent_message"}
          <MarkdownView source={step.text} class="break-words py-1 text-sm text-primary/85" />
        {:else if step.type === "thought"}
          <div class="whitespace-pre-wrap break-words py-1 text-xs text-muted italic">{step.text}</div>
        {/if}
      {/each}
    </div>
    {#if result}
      <div class="min-w-0">
        <div class="mb-1 text-3xs tracking-[0.12em] text-muted uppercase">Result</div>
        <MarkdownView source={result} class="break-words text-sm" />
      </div>
    {/if}
  </AgentChatWorkRow>
  {#if detail && !open}
    <div class="ms-7.5 truncate pb-1 font-mono text-xs text-muted/80" title={detail}>{detail}</div>
  {/if}
</div>
