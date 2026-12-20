<script lang="ts">
  import AgentChatElicitationCard from "./AgentChatElicitationCard.svelte";
  import AgentChatInterruptedCard from "./AgentChatInterruptedCard.svelte";
  import AgentChatPermissionCard from "./AgentChatPermissionCard.svelte";
  import AgentChatToolCall from "./AgentChatToolCall.svelte";
  import AgentChatWorkRow from "./AgentChatWorkRow.svelte";
  import ChatIcon from "./ChatIcon.svelte";
  import CopyButton from "./CopyButton.svelte";
  import MarkdownView from "./MarkdownView.svelte";
  import { loosePlace, type ItemPlace } from "./agent-chat-timeline";
  import type { AgentChatElicitationAnswerRequest, AgentChatItem } from "./types";

  /** One item of the ACP chat transcript, whatever its type. */
  let {
    item,
    busy,
    canContinue,
    live = false,
    place = loosePlace,
    onpermission,
    onelicitation,
    oncancelturn,
    oncontinue,
  }: {
    item: AgentChatItem;
    /** The item's answer is in flight. */
    busy: boolean;
    /** Continue applies: no turn runs and nothing was sent since the interruption. */
    canContinue: boolean;
    /** The last item of the running turn: its text is still coming. */
    live?: boolean;
    place?: ItemPlace;
    onpermission: (requestId: string, optionId: string) => void;
    onelicitation: (requestId: string, answer: AgentChatElicitationAnswerRequest) => void;
    oncancelturn: () => void;
    oncontinue: () => void;
  } = $props();

  const planMarks = { pending: "circle", in_progress: "circle-half", completed: "circle-check" } as const;
  const planStatusLabels = { pending: "Pending", in_progress: "In progress", completed: "Completed" };
  const noticeTones = {
    info: "border-edge/60 text-muted",
    warning: "border-warning/40 text-warning",
    error: "border-danger/40 text-danger",
  };
  const actionsClass =
    "flex h-6 items-center opacity-0 transition-opacity duration-200 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100";
</script>

{#if item.type === "user_message"}
  <div class="group flex flex-col items-end gap-1">
    <div
      class="max-w-[80%] min-w-0 rounded-2xl border border-edge/50 bg-hover p-3 text-sm leading-relaxed text-primary {place.stacked
        ? 'rounded-tr-md'
        : ''}"
    >
      <div class="break-words whitespace-pre-wrap">{item.text}</div>
      {#if item.attachments.length > 0}
        <div class="mt-2 flex flex-wrap gap-1 text-3xs text-muted">
          {#each item.attachments as attachment, index (index)}
            <span class="rounded-md border border-edge/70 px-1.5 py-0.5"
              >{attachment.type === "image" ? "image" : attachment.name}</span
            >
          {/each}
        </div>
      {/if}
    </div>
    <div class={actionsClass}><CopyButton text={item.text} label="Copy message" /></div>
  </div>
{:else if item.type === "agent_message"}
  <div class="group min-w-0 px-1">
    <MarkdownView source={item.text} streaming={live} class="break-words text-primary/90" />
    {#if place.replyText !== null && !live}
      <div class="{actionsClass} mt-1 -ms-1"><CopyButton text={place.replyText} label="Copy reply" /></div>
    {/if}
  </div>
{:else if item.type === "thought"}
  <AgentChatWorkRow icon="brain" label={live ? "Thinking" : "Thought"} {live} peek={item.text !== ""}>
    <div class="break-words whitespace-pre-wrap">{item.text}</div>
  </AgentChatWorkRow>
{:else if item.type === "tool_call"}
  <AgentChatToolCall {item} />
{:else if item.type === "plan"}
  {@const done = item.entries.filter((entry) => entry.status === "completed").length}
  <div class="min-w-0 rounded-xl border border-edge/60 bg-topbar/40 px-3.5 py-3 text-sm">
    <div class="mb-2 flex items-center gap-2 text-xs text-muted">
      <span class="font-medium text-primary/90">Plan</span>
      {#if item.entries.length > 0}
        <span class="tabular-nums">{done}/{item.entries.length}</span>
      {/if}
    </div>
    {#if item.entries.length > 0}
      <ul class="flex flex-col gap-1.5">
        {#each item.entries as entry, index (index)}
          <li class="flex gap-2 {entry.status === 'completed' ? 'text-muted line-through' : 'text-primary/90'}">
            <span
              class="mt-0.5 shrink-0 {entry.status === 'in_progress'
                ? 'text-accent'
                : entry.status === 'completed'
                  ? 'text-success/80'
                  : 'text-muted'}"
            >
              <ChatIcon name={planMarks[entry.status]} size={15} />
              <span class="sr-only">{planStatusLabels[entry.status]}:</span>
            </span>
            <span class="min-w-0 break-words">{entry.content}</span>
          </li>
        {/each}
      </ul>
    {:else if item.markdown}
      <MarkdownView source={item.markdown} />
    {/if}
  </div>
{:else if item.type === "permission_request"}
  <AgentChatPermissionCard {item} {busy} onanswer={(optionId) => onpermission(item.id, optionId)} {oncancelturn} />
{:else if item.type === "elicitation"}
  <AgentChatElicitationCard {item} {busy} onanswer={(answer) => onelicitation(item.id, answer)} />
{:else if item.type === "turn_interrupted"}
  <AgentChatInterruptedCard disabled={!canContinue} {oncontinue} />
{:else if item.type === "notice"}
  <div class="min-w-0 rounded-lg border px-3 py-2 text-xs {noticeTones[item.severity]}">
    <span class="break-words whitespace-pre-wrap">{item.text}</span>
  </div>
{/if}
