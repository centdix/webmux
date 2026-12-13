<script lang="ts">
  import { tick } from "svelte";
  import AgentChatComposer from "./AgentChatComposer.svelte";
  import AgentChatItemView from "./AgentChatItemView.svelte";
  import { pendingOutsidePage } from "./agent-chat";
  import type { AgentChatStore } from "./agent-chat-store.svelte";
  import type { AgentChatItem } from "./types";

  /** The ACP chat of a worktree: the transcript (older pages load on scroll-up), the pending
   *  requests, and the composer. */
  let { store, agentLabel }: { store: AgentChatStore; agentLabel: string } = $props();

  const LOAD_OLDER_THRESHOLD_PX = 120;
  const STICK_TO_BOTTOM_PX = 80;

  let viewport = $state<HTMLDivElement | null>(null);
  let stickToBottom = true;

  let chat = $derived(store.chat);
  let session = $derived(chat?.session ?? null);
  let running = $derived(session?.running ?? false);
  let lastUserSeq = $derived(chat?.items.findLast((item) => item.type === "user_message")?.seq ?? -1);
  let pinned = $derived(chat ? pendingOutsidePage(chat) : []);
  let lastItem = $derived(chat?.items.at(-1));
  let lastTextLength = $derived(
    lastItem && (lastItem.type === "agent_message" || lastItem.type === "thought") ? lastItem.text.length : 0,
  );

  async function loadOlder(): Promise<void> {
    const el = viewport;
    if (!el) return;
    const fromBottom = el.scrollHeight - el.scrollTop;
    await store.loadOlder();
    await tick();
    el.scrollTop = el.scrollHeight - fromBottom;
  }

  function handleScroll(): void {
    const el = viewport;
    if (!el) return;
    stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_TO_BOTTOM_PX;
    if (el.scrollTop < LOAD_OLDER_THRESHOLD_PX && chat?.hasMore && !store.loadingOlder) void loadOlder();
  }

  $effect(() => {
    void chat?.epoch;
    void lastItem?.id;
    void lastTextLength;
    void pinned.length;
    void running;
    const el = viewport;
    if (!el || !stickToBottom) return;
    void tick().then(() => el.scrollTo({ top: el.scrollHeight }));
  });

  function cont(): void {
    void store.send("Continue");
  }
</script>

{#snippet itemView(item: AgentChatItem)}
  <AgentChatItemView
    {item}
    busy={store.answering.has(item.id)}
    canContinue={!running && item.seq > lastUserSeq}
    onpermission={(requestId, optionId) => void store.answerPermission(requestId, optionId)}
    onelicitation={(requestId, answer) => void store.answerElicitation(requestId, answer)}
    oncancelturn={() => void store.cancel()}
    oncontinue={cont}
  />
{/snippet}

<section class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface">
  {#if store.error}
    <div class="mx-4 mt-3 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-primary" role="alert">
      {store.error}
    </div>
  {/if}
  {#if session?.adapter === "failed"}
    <div class="mx-4 mt-3 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-primary">
      {agentLabel} could not start{session.error ? `: ${session.error}` : "."}
    </div>
  {/if}

  <div
    bind:this={viewport}
    onscroll={handleScroll}
    class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden px-4 pb-4 pt-4"
    data-testid="agent-chat-transcript"
  >
    {#if !chat}
      <div class="rounded-md border border-edge bg-topbar px-4 py-5 text-sm text-muted">
        Connecting to the {agentLabel} session...
      </div>
    {:else}
      {#if chat.hasMore}
        <button
          type="button"
          class="self-center rounded-md px-3 py-1 text-[11px] text-muted hover:bg-hover hover:text-primary"
          onclick={() => void loadOlder()}
          disabled={store.loadingOlder}
        >
          {store.loadingOlder ? "Loading older messages..." : "Load older messages"}
        </button>
      {/if}
      {#if chat.items.length === 0 && pinned.length === 0}
        <div class="rounded-md border border-edge bg-topbar px-4 py-5 text-sm text-muted">
          No messages yet. Send the first prompt to start this chat.
        </div>
      {/if}
      {#each chat.items as item (item.id)}
        {@render itemView(item)}
      {/each}
      {#each pinned as item (item.id)}
        {@render itemView(item)}
      {/each}
      {#if running || store.sending}
        <div
          class="flex max-w-[88%] items-center gap-2 self-start rounded-md border border-edge bg-topbar px-3 py-2 text-xs text-muted"
        >
          <span class="spinner"></span>
          {session?.waiting ? `${agentLabel} is waiting for you` : `${agentLabel} is working`}
        </div>
      {/if}
    {/if}
  </div>

  <AgentChatComposer
    {session}
    sending={store.sending}
    onsend={(text) => store.send(text)}
    oncancel={() => void store.cancel()}
    onconfig={(configId, value) => void store.setConfigOption(configId, value)}
  />
</section>
