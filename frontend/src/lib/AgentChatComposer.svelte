<script lang="ts">
  import { matchSlashCommands } from "./agent-chat";
  import type { AgentChatSession } from "./types";

  /** The ACP chat composer: send or stop, slash commands, and the settings the adapter advertises. */
  let {
    session,
    sending,
    onsend,
    oncancel,
    onconfig,
  }: {
    /** null until the first snapshot. */
    session: AgentChatSession | null;
    sending: boolean;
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

  async function send(): Promise<void> {
    if (!canSend) return;
    if (await onsend(text)) text = "";
  }

  function pickCommand(name: string): void {
    text = `/${name} `;
    highlighted = 0;
  }

  function handleKeydown(event: KeyboardEvent): void {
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
        dismissedFor = text;
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  }
</script>

<div
  class="border-t border-edge bg-topbar px-4 pb-4 pt-3"
  style="padding-bottom: max(1rem, env(safe-area-inset-bottom, 0px));"
>
  <div class="relative">
    {#if commands.length > 0}
      <ul
        class="absolute bottom-full left-0 right-0 z-10 mb-2 max-h-56 overflow-y-auto rounded-md border border-edge bg-surface py-1 text-xs shadow-lg"
        role="listbox"
        aria-label="Slash commands"
      >
        {#each commands as command, index (command.name)}
          <li role="option" aria-selected={index === highlighted}>
            <button
              type="button"
              class="flex w-full items-baseline gap-2 px-3 py-1.5 text-left {index === highlighted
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
      aria-label="Message"
      class="block min-h-[5.25rem] w-full max-w-full resize-none rounded-2xl border border-edge bg-surface py-3 pl-4 pr-14 text-sm text-primary outline-none transition placeholder:text-muted/70 focus:border-accent"
      placeholder={session?.commands.length ? "ask anything, / for commands" : "ask anything"}
      bind:value={text}
      oninput={() => (highlighted = 0)}
      onkeydown={handleKeydown}
      disabled={sending}></textarea>
    {#if running}
      <button
        type="button"
        aria-label="Stop"
        title="Stop the turn"
        class="absolute right-3 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-md text-muted transition hover:bg-hover hover:text-primary"
        onclick={oncancel}
      >
        <svg
          aria-hidden="true"
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
        >
          <rect x="7" y="7" width="10" height="10" rx="1.5" />
        </svg>
      </button>
    {:else}
      <button
        type="button"
        aria-label="Send"
        class="absolute right-3 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-md text-muted transition enabled:hover:bg-hover enabled:hover:text-primary disabled:cursor-not-allowed disabled:opacity-45"
        onclick={() => void send()}
        disabled={!canSend}
      >
        <svg
          aria-hidden="true"
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="m9 10-4 4 4 4" />
          <path d="M5 14h11a4 4 0 0 0 4-4V6" />
        </svg>
      </button>
    {/if}
  </div>

  {#if session && session.configOptions.length > 0}
    <div
      class="mt-2 flex flex-nowrap items-center gap-3 overflow-x-auto whitespace-nowrap text-[11px] text-muted md:flex-wrap"
      data-testid="agent-chat-settings"
    >
      {#each session.configOptions as option (option.id)}
        {#if option.type === "select"}
          <label class="flex shrink-0 items-center gap-1.5" title={option.description ?? undefined}>
            <span>{option.name}</span>
            <select
              aria-label={option.name}
              class="max-w-[8rem] md:max-w-[12rem] rounded border border-edge bg-surface px-1.5 py-0.5 text-[11px] text-primary"
              value={option.currentValue}
              onchange={(event) => onconfig(option.id, event.currentTarget.value)}
            >
              {#each option.options as choice (choice.value)}
                <option value={choice.value} title={choice.description ?? undefined}
                  >{choice.group ? `${choice.group} · ` : ""}{choice.name}</option
                >
              {/each}
            </select>
          </label>
        {:else}
          <label class="flex shrink-0 items-center gap-1.5" title={option.description ?? undefined}>
            <input
              type="checkbox"
              checked={option.currentValue}
              onchange={(event) => onconfig(option.id, event.currentTarget.checked)}
            />
            <span>{option.name}</span>
          </label>
        {/if}
      {/each}
    </div>
  {/if}
</div>
