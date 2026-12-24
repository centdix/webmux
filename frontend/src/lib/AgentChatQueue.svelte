<script lang="ts">
  import type { AgentChatQueuedMessage } from "./types";

  /** The messages waiting for the running turn to end, above the composer: send now, edit, or remove. One
   *  that could not be sent says why, and offers to retry. */
  let {
    queued,
    paused,
    running,
    canSteer,
    editingId,
    onsendnow,
    onedit,
    onremove,
  }: {
    queued: AgentChatQueuedMessage[];
    paused: boolean;
    running: boolean;
    canSteer: boolean;
    /** The message being edited in the composer. */
    editingId: string | null;
    onsendnow: (queuedId: string) => void;
    onedit: (message: AgentChatQueuedMessage) => void;
    onremove: (queuedId: string) => void;
  } = $props();

  let canSendNow = $derived(!running || canSteer);
  const iconButton =
    "flex size-6 shrink-0 items-center justify-center rounded text-muted transition hover:bg-hover hover:text-primary";
</script>

<div class="mb-2 flex flex-col gap-1" data-testid="agent-chat-queue">
  {#if paused && !queued.some((message) => message.sendError)}
    <p class="text-[11px] text-muted">Queue paused after the turn stopped: it resumes after your next message.</p>
  {/if}
  <ul class="flex max-h-32 flex-col gap-1 overflow-y-auto" aria-label="Queued messages">
    {#each queued as message (message.id)}
      <li
        class="flex items-center gap-1 rounded-lg border border-dashed px-2.5 py-1 text-xs text-primary {editingId ===
        message.id
          ? 'border-accent'
          : message.sendError
            ? 'border-danger/40 bg-danger/10'
            : 'border-edge'}"
      >
        <div class="min-w-0 flex-1">
          <p class="truncate" title={message.text}>{message.text}</p>
          {#if message.sendError}
            <p class="text-[11px] text-muted" role="alert">Not sent: {message.sendError}</p>
          {/if}
        </div>
        {#if editingId === message.id}
          <span class="shrink-0 text-[11px] text-muted">editing</span>
        {/if}
        {#if canSendNow && message.sendError}
          <button
            type="button"
            class="shrink-0 rounded px-2 py-1 text-xs text-accent transition hover:bg-hover"
            onclick={() => onsendnow(message.id)}>Retry</button
          >
        {:else if canSendNow}
          <button
            type="button"
            class={iconButton}
            aria-label="Send now"
            title={running ? "Send into the current turn" : "Send now"}
            onclick={() => onsendnow(message.id)}
          >
            <svg
              aria-hidden="true"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <polyline points="15 14 20 9 15 4" />
              <path d="M4 20v-7a4 4 0 0 1 4-4h12" />
            </svg>
          </button>
        {/if}
        <button
          type="button"
          class={iconButton}
          aria-label="Edit"
          title="Edit in the composer (Alt+↑ edits the last one)"
          onclick={() => onedit(message)}
        >
          <svg
            aria-hidden="true"
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M12 20h9" />
            <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
          </svg>
        </button>
        <button
          type="button"
          class={iconButton}
          aria-label="Remove from queue"
          title="Remove from queue"
          onclick={() => onremove(message.id)}
        >
          <svg
            aria-hidden="true"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>
      </li>
    {/each}
  </ul>
</div>
