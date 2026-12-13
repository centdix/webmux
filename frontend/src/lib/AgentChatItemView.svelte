<script lang="ts">
  import AgentChatElicitationCard from "./AgentChatElicitationCard.svelte";
  import AgentChatInterruptedCard from "./AgentChatInterruptedCard.svelte";
  import AgentChatPermissionCard from "./AgentChatPermissionCard.svelte";
  import AgentChatToolCall from "./AgentChatToolCall.svelte";
  import MarkdownView from "./MarkdownView.svelte";
  import type { AgentChatElicitationAnswerRequest, AgentChatItem } from "./types";

  /** One item of the ACP chat transcript, whatever its type. */
  let {
    item,
    busy,
    canContinue,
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
    onpermission: (requestId: string, optionId: string) => void;
    onelicitation: (requestId: string, answer: AgentChatElicitationAnswerRequest) => void;
    oncancelturn: () => void;
    oncontinue: () => void;
  } = $props();

  const planMarks = { pending: "○", in_progress: "◐", completed: "●" };
  const noticeTones = {
    info: "border-edge/70 text-muted",
    warning: "border-warning/40 text-warning",
    error: "border-danger/40 text-danger",
  };
</script>

{#if item.type === "user_message"}
  <div class="self-end max-w-[88%] min-w-0 rounded-2xl bg-accent px-4 py-3 text-sm text-white">
    <div class="whitespace-pre-wrap break-words">{item.text}</div>
    {#if item.attachments.length > 0}
      <div class="mt-2 flex flex-wrap gap-1 text-[10px] text-white/80">
        {#each item.attachments as attachment, index (index)}
          <span class="rounded border border-white/30 px-1.5 py-0.5"
            >{attachment.type === "image" ? "image" : attachment.name}</span
          >
        {/each}
      </div>
    {/if}
  </div>
{:else if item.type === "agent_message"}
  <div class="self-start max-w-[88%] min-w-0 rounded-2xl border border-edge bg-topbar px-4 py-3">
    <MarkdownView source={item.text} class="break-words" />
  </div>
{:else if item.type === "thought"}
  <details class="self-start max-w-[88%] min-w-0 rounded-md border border-edge bg-topbar/60 text-xs text-muted">
    <summary class="cursor-pointer px-3 py-2 uppercase tracking-[0.12em]">Thinking</summary>
    <div class="whitespace-pre-wrap break-words border-t border-edge/60 px-3 py-2 text-primary/85">{item.text}</div>
  </details>
{:else if item.type === "tool_call"}
  <AgentChatToolCall {item} />
{:else if item.type === "plan"}
  <div class="self-start w-full max-w-[94%] min-w-0 rounded-md border border-edge/70 bg-topbar/40 px-3 py-2 text-xs">
    <div class="mb-2 text-[10px] uppercase tracking-[0.12em] text-muted">Plan</div>
    {#if item.entries.length > 0}
      <ul class="flex flex-col gap-1">
        {#each item.entries as entry, index (index)}
          <li class="flex gap-2 {entry.status === 'completed' ? 'text-muted line-through' : 'text-primary'}">
            <span class="shrink-0 {entry.status === 'in_progress' ? 'text-accent' : ''}" aria-label={entry.status}
              >{planMarks[entry.status]}</span
            >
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
  <div class="self-start max-w-[94%] min-w-0 rounded-md border px-3 py-2 text-xs {noticeTones[item.severity]}">
    <span class="whitespace-pre-wrap break-words">{item.text}</span>
  </div>
{/if}
