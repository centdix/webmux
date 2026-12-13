<script lang="ts">
  import type { Snippet } from "svelte";
  import AgentChatConfigChips from "./AgentChatConfigChips.svelte";
  import { matchSlashCommands } from "./agent-chat";
  import type { AgentChatSession } from "./types";

  /** The ACP chat composer, a card under the transcript: send or stop (Esc), slash commands, the
   *  settings the adapter advertises, and `dock` (the pending requests) attached on top. */
  let {
    session,
    sending,
    dock,
    onsend,
    oncancel,
    onconfig,
  }: {
    /** null until the first snapshot. */
    session: AgentChatSession | null;
    sending: boolean;
    dock?: Snippet;
    onsend: (text: string) => Promise<boolean>;
    oncancel: () => void;
    onconfig: (configId: string, value: string | boolean) => void;
  } = $props();

  let text = $state("");
  let highlighted = $state(0);
  let dismissedFor = $state<string | null>(null);

  let running = $derived(session?.running ?? false);
  let canSend = $derived(session !== null && !running && !sending && text.trim().length > 0);
  let commands = $derived(dismissedFor === text ? [] : matchSlashCommands(session?.commands ?? [], text));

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

  async function send(): Promise<void> {
    if (!canSend) return;
    if (await onsend(text)) text = "";
  }

  function pickCommand(name: string): void {
    text = `/${name} `;
    highlighted = 0;
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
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
    if (event.key === "Escape" && running) {
      event.preventDefault();
      oncancel();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  }
</script>

<div
  class="mx-auto w-full max-w-[46rem] px-4 md:px-8"
  style="padding-bottom: max(0.75rem, env(safe-area-inset-bottom, 0px));"
>
  {@render dock?.()}
  <div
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
      {@attach autoGrow}
      {@attach refitOnResize}
      aria-label="Message"
      rows="2"
      class="block max-h-[30dvh] min-h-[3.25rem] md:max-h-[40vh] w-full resize-none overflow-y-auto bg-transparent px-4 pb-2 pt-3.5 text-sm text-primary outline-none placeholder:text-muted/70"
      placeholder={session?.commands.length ? "Ask anything, / for commands" : "Ask anything"}
      bind:value={text}
      oninput={() => (highlighted = 0)}
      onkeydown={handleKeydown}
      disabled={sending}></textarea>
    <div class="flex items-center gap-1 px-2 pb-2">
      {#if session && session.configOptions.length > 0}
        <AgentChatConfigChips options={session.configOptions} {onconfig} />
      {:else}
        <div class="flex-1"></div>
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
      {:else}
        <button
          type="button"
          aria-label="Send"
          title="Send (Enter)"
          class="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-white transition-all duration-150 enabled:hover:scale-105 enabled:active:scale-95 disabled:cursor-not-allowed disabled:bg-primary/12 disabled:text-muted"
          onclick={() => void send()}
          disabled={!canSend}
        >
          <svg
            aria-hidden="true"
            width="14"
            height="14"
            viewBox="0 0 14 14"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M7 12V2M2.5 6.5 7 2l4.5 4.5" />
          </svg>
        </button>
      {/if}
    </div>
  </div>
</div>
