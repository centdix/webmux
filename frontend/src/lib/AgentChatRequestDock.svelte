<script lang="ts">
  import AgentChatElicitationCard from "./AgentChatElicitationCard.svelte";
  import AgentChatPermissionCard from "./AgentChatPermissionCard.svelte";
  import type { AgentChatElicitationAnswerRequest, AgentChatItem } from "./types";

  /** The pending permissions and questions, docked on top of the composer: the oldest one, with
   *  how many wait. */
  let {
    requests,
    busy,
    shortcutScope,
    onpermission,
    onelicitation,
    oncancelturn,
  }: {
    requests: AgentChatItem[];
    /** The request's answer is in flight. */
    busy: (requestId: string) => boolean;
    /** Where the question shortcuts listen: the chat panel. */
    shortcutScope: HTMLElement | null;
    onpermission: (requestId: string, optionId: string) => void;
    onelicitation: (requestId: string, answer: AgentChatElicitationAnswerRequest) => void;
    oncancelturn: () => void;
  } = $props();
</script>

{#snippet counter()}
  {#if requests.length > 1}
    <span class="shrink-0 font-mono text-3xs text-muted tabular-nums" title="{requests.length} requests waiting"
      >1/{requests.length}</span
    >
  {/if}
{/snippet}

{#if requests.length > 0}
  <div
    class="dock relative mx-[1.375rem] -mb-px max-h-[30dvh] md:max-h-[40vh] overflow-y-auto rounded-t-xl border border-b-0 border-edge/70 bg-topbar px-3.5 pb-3 pt-2.5"
    data-testid="agent-chat-request-dock"
    data-request-dock
  >
    {#each requests.slice(0, 1) as current (current.id)}
      <div class="animate-step-in">
        {#if current.type === "permission_request"}
          <AgentChatPermissionCard
            item={current}
            busy={busy(current.id)}
            aside={counter}
            onanswer={(optionId) => onpermission(current.id, optionId)}
            {oncancelturn}
          />
        {:else if current.type === "elicitation"}
          <AgentChatElicitationCard
            item={current}
            busy={busy(current.id)}
            aside={counter}
            {shortcutScope}
            onanswer={(answer) => onelicitation(current.id, answer)}
          />
        {/if}
      </div>
    {/each}
  </div>
{/if}

<style>
  .dock {
    animation: dock-up 220ms var(--ease-drawer) backwards;
  }

  @keyframes dock-up {
    from {
      opacity: 0;
      translate: 0 1.5rem;
    }
  }
</style>
