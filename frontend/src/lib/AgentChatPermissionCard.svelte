<script lang="ts">
  import ActionCard from "./ActionCard.svelte";
  import AgentChatToolContent from "./AgentChatToolContent.svelte";
  import Btn from "./Btn.svelte";
  import MarkdownView from "./MarkdownView.svelte";
  import { formatRawValue, splitPermissionOptions } from "./agent-chat";
  import type { AgentChatItem } from "./types";

  /** A permission the agent asks for; `toolKind: "switch_mode"` is a plan approval. Always
   *  refusable: without a reject option, refusing stops the turn. */
  let {
    item,
    busy = false,
    onanswer,
    oncancelturn,
  }: {
    item: Extract<AgentChatItem, { type: "permission_request" }>;
    busy?: boolean;
    onanswer: (optionId: string) => void;
    oncancelturn: () => void;
  } = $props();

  let isPlan = $derived(item.toolKind === "switch_mode");
  let options = $derived(splitPermissionOptions(item.options));
  let rawInput = $derived(item.content.length === 0 && !item.plan ? formatRawValue(item.rawInput) : null);
  let status = $derived.by(() => {
    if (item.status === "cancelled") return "Cancelled";
    if (item.status === "selected") {
      const chosen = item.options.find((option) => option.optionId === item.selectedOptionId);
      return chosen ? chosen.name : "Answered";
    }
    return null;
  });
</script>

{#snippet actions()}
  {#each options.reject as option (option.optionId)}
    <Btn variant="danger-outline" disabled={busy} onclick={() => onanswer(option.optionId)}>{option.name}</Btn>
  {:else}
    <Btn variant="danger-outline" disabled={busy} onclick={oncancelturn} title="Refuse and stop the turn">Refuse</Btn>
  {/each}
  {#each options.allow as option, index (option.optionId)}
    <Btn variant={index === 0 ? "cta" : "default"} disabled={busy} onclick={() => onanswer(option.optionId)}>
      {option.name}
    </Btn>
  {/each}
{/snippet}

<ActionCard label={isPlan ? "Plan approval" : "Permission"} tone="warning" {status} {actions}>
  <div class="text-sm text-primary break-words">{item.title}</div>
  {#if item.plan}
    <MarkdownView source={item.plan} class="max-h-[24rem] overflow-auto rounded border border-edge/60 px-3 py-2" />
  {:else if item.content.length > 0}
    <AgentChatToolContent content={item.content} />
  {:else if rawInput !== null}
    <pre
      class="max-h-[18rem] overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-primary">{rawInput}</pre>
  {/if}
</ActionCard>
