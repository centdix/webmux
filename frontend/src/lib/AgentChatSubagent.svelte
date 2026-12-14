<script lang="ts">
  import AgentChatToolCall from "./AgentChatToolCall.svelte";
  import AgentChatWorkRow from "./AgentChatWorkRow.svelte";
  import Btn from "./Btn.svelte";
  import MarkdownView from "./MarkdownView.svelte";
  import { subagentPreview, subagentResult, type SubagentLoad } from "./agent-chat";
  import { isLiveTool } from "./agent-chat-timeline";
  import type { AgentChatItem, AgentChatSubagent } from "./types";

  /** A tool call that launched a subagent: one work-log line (description, type, step count) with the step
   *  it runs or its result's first line under it; it unfolds on its steps and its result. */
  let {
    item,
    subagent,
    steps,
    load,
    onexpand,
  }: {
    item: Extract<AgentChatItem, { type: "tool_call" }>;
    subagent: AgentChatSubagent;
    /** The steps the client holds; undefined until fetched or streamed. */
    steps: AgentChatItem[] | undefined;
    /** Where the fetch of its steps stands; undefined before the first. */
    load: SubagentLoad | undefined;
    /** The row was opened, or a failed fetch retried: fetch its steps unless the client has them already. */
    onexpand: () => void;
  } = $props();

  const FOLLOW_END_PX = 24;

  let open = $state(false);
  let list = $state<HTMLDivElement | null>(null);
  /** The step list is scrolled to its end: it stays there as steps come. */
  let followEnd = true;
  let running = $derived(isLiveTool(item) || subagent.inBackground);
  let result = $derived(running ? null : subagentResult(item));
  let detail = $derived(running ? subagent.currentStep : subagentPreview(result));
  let meta = $derived(
    [subagent.agentType, subagent.steps > 0 ? `${subagent.steps} ${subagent.steps === 1 ? "step" : "steps"}` : null]
      .filter(Boolean)
      .join(" · "),
  );
  let shownSteps = $derived(steps?.filter((step) => step.type === "tool_call").length ?? 0);

  function handleScroll(): void {
    if (list) followEnd = list.scrollHeight - list.scrollTop - list.clientHeight < FOLLOW_END_PX;
  }

  $effect(() => {
    void steps;
    if (list && followEnd) list.scrollTop = list.scrollHeight;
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
    ontoggle={(opened) => {
      if (opened) onexpand();
    }}
  >
    {#if load === "failed"}
      <div class="flex items-center gap-2 text-xs text-danger">
        Couldn't load steps
        <Btn small type="button" onclick={onexpand}>Retry</Btn>
      </div>
    {:else if load === "truncated"}
      <div class="text-xs text-muted">Showing the newest {shownSteps} of {subagent.steps} steps</div>
    {/if}
    <div
      bind:this={list}
      class="flex max-h-[28rem] min-w-0 flex-col overflow-y-auto border-l border-edge/70 ps-2"
      data-testid="agent-chat-subagent-steps"
      onscroll={handleScroll}
    >
      {#if !steps?.length}
        {#if load === "loading"}
          <div class="text-xs text-muted" aria-live="polite">Loading steps...</div>
        {:else if load !== "failed"}
          <div class="text-xs text-muted">
            {running ? "No steps yet." : "No steps to show: a reloaded session does not bring back a subagent's steps."}
          </div>
        {/if}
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
