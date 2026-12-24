<script lang="ts">
  import { tick } from "svelte";
  import { on } from "svelte/events";
  import AgentChatComposer from "./AgentChatComposer.svelte";
  import AgentChatItemView from "./AgentChatItemView.svelte";
  import AgentChatSubagent from "./AgentChatSubagent.svelte";
  import AgentChatTimeline from "./AgentChatTimeline.svelte";
  import AgentChatWorkingRow from "./AgentChatWorkingRow.svelte";
  import ChatIcon from "./ChatIcon.svelte";
  import {
    buildTimelineRows,
    loosePlace,
    reuseRows,
    runningToolTitle,
    type ItemPlace,
    type TimelineRow,
  } from "./agent-chat-timeline";
  import AgentChatRequestDock from "./AgentChatRequestDock.svelte";
  import { splitPendingRequests } from "./agent-chat-composer";
  import type { AgentChatStore } from "./agent-chat-store.svelte";
  import type { AgentChatItem } from "./types";
  import { isTextEntryTarget } from "./utils";

  /** The ACP chat of a worktree: the transcript (older pages load on scroll-up), and the composer
   *  with the pending requests docked on it. Esc stops a running turn. */
  let {
    store,
    agentLabel,
    autofocus = false,
  }: { store: AgentChatStore; agentLabel: string; autofocus?: boolean } = $props();

  const LOAD_OLDER_THRESHOLD_PX = 120;
  const STICK_TO_BOTTOM_PX = 80;

  let viewport = $state<HTMLDivElement | null>(null);
  let panel = $state<HTMLElement | null>(null);
  let stickToBottom = true;
  /** Scrolled up away from the end: offer to jump back. */
  let awayFromEnd = $state(false);

  let chat = $derived(store.chat);
  let session = $derived(chat?.session ?? null);
  let running = $derived(session?.running ?? false);
  let lastUserSeq = $derived(chat?.items.findLast((item) => item.type === "user_message")?.seq ?? -1);
  let requests = $derived(chat ? splitPendingRequests(chat) : { transcript: [], pending: [] });
  let lastItem = $derived(chat?.items.at(-1));
  let liveTurnId = $derived(running ? (session?.activeTurnId ?? lastItem?.turnId ?? null) : null);
  // Rows that did not change keep their object, so a streamed delta re-renders only its own row.
  let previousRows: TimelineRow[] = [];
  let rows = $derived.by(() => {
    previousRows = reuseRows(previousRows, chat ? buildTimelineRows(requests.transcript, liveTurnId) : []);
    return previousRows;
  });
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
    awayFromEnd = !stickToBottom;
    if (el.scrollTop < LOAD_OLDER_THRESHOLD_PX && chat?.hasMore && !store.loadingOlder) void loadOlder();
  }

  $effect(() => {
    void chat?.epoch;
    void lastItem?.id;
    void lastTextLength;
    void running;
    const el = viewport;
    if (!el || !stickToBottom) return;
    void tick().then(() => el.scrollTo({ top: el.scrollHeight }));
  });

  /** Stays at the end while the viewport shrinks (the composer grows, a request docks). */
  function keepEndOnResize(el: HTMLElement): () => void {
    const observer = new ResizeObserver(() => {
      if (stickToBottom) el.scrollTo({ top: el.scrollHeight });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }

  function scrollToEnd(): void {
    stickToBottom = true;
    viewport?.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" });
  }

  function cont(): void {
    void store.send("Continue");
  }

  /** Esc anywhere in the panel stops a running turn, unless something inside (a menu, the
   *  composer's popup) already took it, or it is typed in a field or the request dock. */
  function escapeCancels(node: HTMLElement): () => void {
    return on(node, "keydown", (event) => {
      if (event.key !== "Escape" || !running || event.defaultPrevented || event.isComposing) return;
      if (isTextEntryTarget(event.target)) return;
      if (event.target instanceof Element && event.target.closest("[data-popup-menu], [data-request-dock]")) return;
      event.preventDefault();
      void store.cancel();
    });
  }
</script>

{#snippet itemView(item: AgentChatItem, place: ItemPlace = loosePlace)}
  {#if item.type === "tool_call" && item.subagent}
    <AgentChatSubagent
      {item}
      subagent={item.subagent}
      steps={store.subagentSteps[item.toolCallId]}
      load={store.subagentLoads.get(item.toolCallId)}
      onexpand={() => void store.loadSubagent(item.toolCallId)}
    />
  {:else}
    <AgentChatItemView
      {item}
      busy={store.answering.has(item.id)}
      canContinue={!running && item.seq > lastUserSeq}
      live={running && item.id === lastItem?.id}
      {place}
      onpermission={(requestId, optionId) => void store.answerPermission(requestId, optionId)}
      onelicitation={(requestId, answer) => void store.answerElicitation(requestId, answer)}
      oncancelturn={() => void store.cancel()}
      oncontinue={cont}
    />
  {/if}
{/snippet}

<section
  bind:this={panel}
  class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface"
  {@attach escapeCancels}
>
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

  <div class="relative flex min-h-0 flex-1 flex-col">
    <div
      bind:this={viewport}
      {@attach keepEndOnResize}
      onscroll={handleScroll}
      class="top-scroll-fade min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain"
      data-testid="agent-chat-transcript"
    >
      <div class="chat-lane flex min-h-full flex-col gap-3 pt-6 pb-6">
        {#if !chat}
          <div class="m-auto text-sm text-muted/80">Connecting to the {agentLabel} session…</div>
        {:else if store.switching}
          <div
            class="m-auto flex items-center gap-2 text-sm text-muted/80"
            role="status"
            data-testid="agent-chat-switching"
          >
            <span class="size-1.5 shrink-0 animate-status-pulse rounded-full bg-muted"></span>
            {store.switching === "new" ? `Starting a new ${agentLabel} session…` : `Loading the ${agentLabel} session…`}
          </div>
        {:else}
          {#if chat.hasMore}
            <button
              type="button"
              class="self-center rounded-full px-3 py-1 text-2xs text-muted transition-colors hover:bg-hover hover:text-primary"
              onclick={() => void loadOlder()}
              disabled={store.loadingOlder}
            >
              {store.loadingOlder ? "Loading older messages…" : "Load older messages"}
            </button>
          {/if}
          {#if chat.items.length === 0 && requests.pending.length === 0}
            <div class="m-auto text-center text-sm text-muted/80">
              No messages yet. Send the first prompt to start this chat.
            </div>
          {/if}
          <AgentChatTimeline {rows} epoch={chat.epoch} item={itemView} />
          {#if running || store.sending}
            <AgentChatWorkingRow
              {agentLabel}
              waiting={session?.waiting ?? false}
              toolTitle={running ? runningToolTitle(chat.items) : null}
              startedAt={session?.activeTurnStartedAt ?? null}
            />
          {/if}
        {/if}
      </div>
    </div>
    {#if awayFromEnd}
      <button
        type="button"
        class="surface-glass absolute bottom-3 left-1/2 flex -translate-x-1/2 animate-step-in cursor-pointer items-center gap-1.5 rounded-full border border-edge/60 px-3 py-1 text-xs text-muted shadow-sm transition-colors hover:text-primary"
        onclick={scrollToEnd}
      >
        <ChatIcon name="arrow-down" size={13} />
        Scroll to end
      </button>
    {/if}
  </div>

  <AgentChatComposer
    draftKey={`${store.project}/${store.worktreeId}`}
    {autofocus}
    {session}
    sending={store.sending || store.switching !== null}
    onsend={(text, mode) => store.send(text, mode)}
    oncancel={() => void store.cancel()}
    onconfig={(configId, value) => void store.setConfigOption(configId, value)}
    oneditqueued={(queuedId, text) => store.editQueued(queuedId, text)}
    onremovequeued={(queuedId) => void store.cancelQueued(queuedId)}
    onsendqueued={(queuedId) => void store.sendQueuedNow(queuedId)}
    onnewsession={() => store.newSession()}
    listsessions={() => store.listSessions()}
    onresumesession={(sessionId) => void store.resumeSession(sessionId)}
  >
    {#snippet dock()}
      <AgentChatRequestDock
        requests={requests.pending}
        busy={(requestId) => store.answering.has(requestId)}
        shortcutScope={panel}
        onpermission={(requestId, optionId) => void store.answerPermission(requestId, optionId)}
        onelicitation={(requestId, answer) => void store.answerElicitation(requestId, answer)}
        oncancelturn={() => void store.cancel()}
      />
    {/snippet}
  </AgentChatComposer>
</section>
