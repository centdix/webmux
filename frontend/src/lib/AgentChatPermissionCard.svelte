<script lang="ts">
  import type { Snippet } from "svelte";
  import AgentChatRequestFrame from "./AgentChatRequestFrame.svelte";
  import AgentChatRequestRecord from "./AgentChatRequestRecord.svelte";
  import AgentChatToolContent from "./AgentChatToolContent.svelte";
  import Btn from "./Btn.svelte";
  import MarkdownView from "./MarkdownView.svelte";
  import { formatRawValue } from "./agent-chat";
  import { permissionActions, permissionOutcome } from "./agent-chat-composer";
  import type { AgentChatItem } from "./types";

  /** A permission the agent asks for; `toolKind: "switch_mode"` is a plan approval. Pending, it
   *  docks on the composer; settled, it is a one-line record. Always refusable: without a reject
   *  option, refusing stops the turn. */
  let {
    item,
    busy = false,
    aside,
    onanswer,
    oncancelturn,
  }: {
    item: Extract<AgentChatItem, { type: "permission_request" }>;
    busy?: boolean;
    aside?: Snippet;
    onanswer: (optionId: string) => void;
    oncancelturn: () => void;
  } = $props();

  let isPlan = $derived(item.toolKind === "switch_mode");
  let actions = $derived(permissionActions(item.options));
  let outcome = $derived(permissionOutcome(item));
  let rawInput = $derived(item.content.length === 0 && !item.plan ? formatRawValue(item.rawInput) : null);
  const previewClass = "max-h-[min(20rem,35vh)] overflow-auto rounded-lg border border-edge bg-surface px-2.5 py-2";
</script>

{#snippet buttons()}
  {#each actions.more as option (option.optionId)}
    <Btn disabled={busy} onclick={() => onanswer(option.optionId)}>{option.name}</Btn>
  {/each}
  {#if actions.reject}
    {@const reject = actions.reject}
    <Btn variant="danger-outline" disabled={busy} onclick={() => onanswer(reject.optionId)}>{reject.name}</Btn>
  {:else}
    <Btn variant="danger-outline" disabled={busy} onclick={oncancelturn} title="Refuse and stop the turn">Refuse</Btn>
  {/if}
  {#if actions.allow}
    {@const allow = actions.allow}
    <Btn variant="cta" disabled={busy} onclick={() => onanswer(allow.optionId)}>{allow.name}</Btn>
  {/if}
{/snippet}

{#if outcome}
  <AgentChatRequestRecord outcome={outcome.label} title={item.title} positive={outcome.allowed} />
{:else}
  <AgentChatRequestFrame kind="permission" label={isPlan ? "Plan approval" : "Permission"} {aside} actions={buttons}>
    <div class="break-words text-sm text-primary">{item.title}</div>
    {#if item.plan}
      <MarkdownView source={item.plan} class={previewClass} />
    {:else if item.content.length > 0}
      <div class="flex max-h-[min(20rem,35vh)] flex-col gap-2 overflow-auto">
        <AgentChatToolContent content={item.content} />
      </div>
    {:else if rawInput !== null}
      <pre class="{previewClass} whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">{rawInput}</pre>
    {/if}
  </AgentChatRequestFrame>
{/if}
