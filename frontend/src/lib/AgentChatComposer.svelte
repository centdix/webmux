<script lang="ts">
  import type { Snippet } from "svelte";
  import AgentChatConfigChips from "./AgentChatConfigChips.svelte";
  import AgentChatQueue from "./AgentChatQueue.svelte";
  import AgentChatResumePicker from "./AgentChatResumePicker.svelte";
  import AgentChatUsage from "./AgentChatUsage.svelte";
  import { chatSlashCommands, composerSendMode, matchSlashCommands, webmuxChatCommand } from "./agent-chat";
  import { loadComposerDraft, saveComposerDraft } from "./agent-chat-composer";
  import type {
    AgentChatQueuedMessage,
    AgentChatSendMode,
    AgentChatSession,
    AgentChatSessionListResponse,
  } from "./types";

  /** The ACP chat composer, a card under the transcript: send, or while a turn runs steer or queue
   *  (mod+Enter for the other) and stop (Esc), the queue, slash commands, the settings the adapter
   *  advertises, and `dock` (the pending requests) attached on top. `/new` (`/clear`) and `/resume` are
   *  webmux's own: they start or reopen a session instead of going to the agent. */
  let {
    draftKey,
    autofocus = false,
    session,
    sending,
    dock,
    onsend,
    oncancel,
    onconfig,
    oneditqueued,
    onremovequeued,
    onsendqueued,
    onnewsession,
    listsessions,
    onresumesession,
  }: {
    /** Identifies the chat whose unsent message the composer keeps across remounts. */
    draftKey: string;
    /** Focuses the message input on mount. */
    autofocus?: boolean;
    /** null until the first snapshot. */
    session: AgentChatSession | null;
    sending: boolean;
    dock?: Snippet;
    /** `mode` is undefined when nothing runs: the message starts a turn. */
    onsend: (text: string, mode: AgentChatSendMode | undefined) => Promise<boolean>;
    oncancel: () => void;
    onconfig: (configId: string, value: string | boolean) => void;
    oneditqueued: (queuedId: string, text: string) => Promise<boolean>;
    onremovequeued: (queuedId: string) => void;
    onsendqueued: (queuedId: string) => void;
    onnewsession: () => Promise<boolean>;
    listsessions: () => Promise<AgentChatSessionListResponse>;
    onresumesession: (sessionId: string) => void;
  } = $props();

  const MOD_KEY = /^Mac/.test(navigator.platform) ? "⌘" : "Ctrl";

  // svelte-ignore state_referenced_locally
  let text = $state(loadComposerDraft(draftKey));
  let highlighted = $state(0);
  let dismissedFor = $state<string | null>(null);
  let textarea = $state<HTMLTextAreaElement | null>(null);
  let card = $state<HTMLDivElement | null>(null);
  /** Where the `/resume` picker opens, while open. */
  let resumeAt = $state<{ x: number; y: number } | null>(null);
  /** The queued message loaded in the composer for editing; the user's own draft waits in `draft`. */
  let editingId = $state<string | null>(null);
  let draft = "";
  /** Shown when the message being edited left the queue (sent, removed) before the edit was saved. */
  let editLost = $state(false);

  let running = $derived(session?.running ?? false);
  let queued = $derived(session?.queued ?? []);
  let editing = $derived(queued.find((message) => message.id === editingId) ?? null);
  let mode = $derived(composerSendMode(session, false));
  let alternateMode = $derived(composerSendMode(session, true));
  let canSend = $derived(session !== null && !sending && text.trim().length > 0);
  let commands = $derived(
    dismissedFor === text ? [] : matchSlashCommands(chatSlashCommands(session?.commands ?? []), text),
  );
  let sendLabel = $derived(
    editing ? "Update queued message" : mode === "steer" ? "Steer" : mode === "queue" ? "Queue" : "Send",
  );
  let sendTitle = $derived.by(() => {
    if (editing) return "Update the queued message (Enter). Esc cancels the edit";
    if (mode === "steer") return `Steer: the agent reads it at its next step. ${MOD_KEY}+Enter queues it instead`;
    if (mode === "queue") {
      return alternateMode === "steer"
        ? `Queue: sent when the turn ends. ${MOD_KEY}+Enter steers it into the turn instead`
        : "Queue: sent when the turn ends (this agent cannot take a message mid-turn)";
    }
    return "Send (Enter)";
  });

  function fitHeight(el: HTMLTextAreaElement): void {
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }

  /** Grows the textarea with its text (CSS caps it). */
  function autoGrow(el: HTMLTextAreaElement): void {
    void text;
    fitHeight(el);
  }

  /** Refits it when its width changes: the same text wraps onto more or fewer lines. */
  function refitOnResize(el: HTMLTextAreaElement): () => void {
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fitHeight(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }

  // While a queued message is edited, the user's own draft is the one to keep.
  $effect(() => {
    saveComposerDraft(draftKey, editingId === null ? text : draft);
  });

  // The edited message left the queue: back to the draft, rather than sending the edit as a new message.
  $effect(() => {
    if (editingId === null || editing) return;
    stopEditing();
    editLost = true;
  });

  async function send(alternate: boolean): Promise<void> {
    if (!canSend) return;
    if (editingId !== null) {
      if (editing && (await oneditqueued(editingId, text))) stopEditing();
      return;
    }
    const command = webmuxChatCommand(text);
    if (command === "new") {
      if (await onnewsession()) text = "";
      return;
    }
    if (command === "resume") {
      text = "";
      openResume();
      return;
    }
    if (await onsend(text, (alternate ? alternateMode : mode) ?? undefined)) text = "";
  }

  const PICKER_GAP_PX = 6;

  function openResume(): void {
    if (!card) return;
    const rect = card.getBoundingClientRect();
    resumeAt = { x: rect.left, y: rect.top - PICKER_GAP_PX };
  }

  function closeResume(): void {
    resumeAt = null;
    textarea?.focus();
  }

  function startEditing(message: AgentChatQueuedMessage): void {
    if (editingId === null) draft = text;
    editLost = false;
    editingId = message.id;
    text = message.text;
    textarea?.focus();
  }

  function stopEditing(): void {
    editingId = null;
    text = draft;
    draft = "";
  }

  /** Completes the command for its arguments; webmux's own take none, so they run right away. */
  function pickCommand(name: string): void {
    highlighted = 0;
    if (webmuxChatCommand(`/${name}`)) {
      text = `/${name}`;
      void send(false);
      return;
    }
    text = `/${name} `;
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    // While the picker loads the focus stays here: its Esc closes it, not the turn.
    if (event.key === "Escape" && resumeAt) {
      event.preventDefault();
      closeResume();
      return;
    }
    if (commands.length > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        highlighted = (highlighted + step + commands.length) % commands.length;
        return;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        const command = commands[Math.min(highlighted, commands.length - 1)];
        if (command) pickCommand(command.name);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        dismissedFor = text;
        return;
      }
    }
    const last = queued.at(-1);
    if (event.key === "ArrowUp" && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && last) {
      event.preventDefault();
      startEditing(last);
      return;
    }
    // An Esc meant to cancel an edit that was just dropped must not stop the turn.
    if (event.key === "Escape" && (editingId !== null || editLost)) {
      event.preventDefault();
      if (editingId !== null) stopEditing();
      editLost = false;
      return;
    }
    if (event.key === "Escape" && running) {
      event.preventDefault();
      oncancel();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send(event.metaKey || event.ctrlKey);
    }
  }
</script>

<div class="chat-lane" style="padding-bottom: max(0.75rem, env(safe-area-inset-bottom, 0px));">
  {@render dock?.()}
  {#if queued.length > 0}
    <AgentChatQueue
      {queued}
      paused={session?.queuePaused ?? false}
      {running}
      canSteer={session?.canSteer ?? false}
      {editingId}
      onsendnow={onsendqueued}
      onedit={startEditing}
      onremove={onremovequeued}
    />
  {/if}
  {#if editLost}
    <p class="mb-2 text-[11px] text-muted" role="status">
      The queued message you were editing was sent or removed: your edit was dropped.
    </p>
  {/if}
  <div
    bind:this={card}
    class="relative rounded-2xl border border-edge/70 bg-topbar shadow-[0_14px_32px_-18px_rgb(0_0_0/75%)] transition-shadow duration-150 focus-within:ring-1 focus-within:ring-accent/40"
  >
    {#if commands.length > 0}
      <ul
        class="absolute bottom-full left-0 right-0 z-10 mb-2 max-h-56 animate-step-in overflow-y-auto rounded-lg border border-edge surface-glass p-1 text-xs shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)]"
        role="listbox"
        aria-label="Slash commands"
      >
        {#each commands as command, index (command.name)}
          <li role="option" aria-selected={index === highlighted}>
            <button
              type="button"
              class="flex w-full items-baseline gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors {index ===
              highlighted
                ? 'bg-hover'
                : ''} hover:bg-hover"
              onmousedown={(event) => event.preventDefault()}
              onclick={() => pickCommand(command.name)}
            >
              <span class="shrink-0 font-mono text-primary">/{command.name}</span>
              {#if command.inputHint}
                <span class="shrink-0 font-mono text-muted">{command.inputHint}</span>
              {/if}
              <span class="min-w-0 truncate text-muted">{command.description}</span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    <textarea
      bind:this={textarea}
      {@attach (el) => {
        if (autofocus) el.focus();
      }}
      {@attach autoGrow}
      {@attach refitOnResize}
      aria-label="Message"
      rows="2"
      class="block max-h-[30dvh] min-h-[3.25rem] md:max-h-[40vh] w-full resize-none overflow-y-auto bg-transparent px-4 pb-2 pt-3.5 text-sm text-primary outline-none placeholder:text-muted/70"
      placeholder={mode === "steer"
        ? "Steer the agent, or queue a message"
        : mode === "queue"
          ? "Queue a message for when this turn ends"
          : "Ask anything, / for commands"}
      bind:value={text}
      oninput={() => {
        highlighted = 0;
        editLost = false;
      }}
      onkeydown={handleKeydown}
      disabled={sending}></textarea>
    <div class="flex items-center gap-1 px-2 pb-2">
      {#if session && session.configOptions.length > 0}
        <AgentChatConfigChips options={session.configOptions} {onconfig} />
      {:else}
        <div class="flex-1"></div>
      {/if}
      {#if session?.usage}
        <AgentChatUsage usage={session.usage} />
      {/if}
      {#if running}
        <button
          type="button"
          aria-label="Stop"
          title="Stop (Esc)"
          class="flex size-8 shrink-0 animate-step-in items-center justify-center rounded-full bg-danger/90 text-white transition-all duration-150 hover:bg-danger active:scale-95"
          onclick={oncancel}
        >
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
            <rect x="1" y="1" width="10" height="10" rx="2" />
          </svg>
        </button>
      {/if}
      <button
        type="button"
        aria-label={sendLabel}
        title={sendTitle}
        class="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-white transition-all duration-150 enabled:hover:scale-105 enabled:active:scale-95 disabled:cursor-not-allowed disabled:bg-primary/12 disabled:text-muted"
        onclick={(event) => void send(event.metaKey || event.ctrlKey)}
        disabled={!canSend}
      >
        <svg
          aria-hidden="true"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          {#if editing}
            <path d="M20 6 9 17l-5-5" />
          {:else if mode === "steer"}
            <polyline points="15 14 20 9 15 4" />
            <path d="M4 20v-7a4 4 0 0 1 4-4h12" />
          {:else if mode === "queue"}
            <path d="M11 12H3" />
            <path d="M16 6H3" />
            <path d="M16 18H3" />
            <path d="M18 9v6" />
            <path d="M21 12h-6" />
          {:else}
            <path d="M12 20V4M5 11l7-7 7 7" />
          {/if}
        </svg>
      </button>
    </div>
  </div>
</div>
{#if resumeAt}
  <AgentChatResumePicker
    x={resumeAt.x}
    y={resumeAt.y}
    load={listsessions}
    onresume={(sessionId) => {
      closeResume();
      onresumesession(sessionId);
    }}
    onclose={closeResume}
  />
{/if}
