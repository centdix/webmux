<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import AgentChatPanel from "./AgentChatPanel.svelte";
  import PaneBar from "./PaneBar.svelte";
  import { AgentChatStore } from "./agent-chat-store.svelte";
  import { hasTerminalWindow, paneTabs } from "./agent-chat-layout";
  import type { WorktreeInfo } from "./types";

  /** A worktree in chat mode. Desktop: the chat, with the worktree's tmux window in a collapsible
   *  panel on the right when it exists. Mobile: a Chat tab next to one tab per pane. */
  let {
    project,
    worktree,
    isMobile,
    terminal,
    onselectpane,
  }: {
    project: string;
    worktree: WorktreeInfo;
    isMobile: boolean;
    /** The terminal attached to the worktree's window, opened on the given pane (mobile). */
    terminal: Snippet<[number | undefined]>;
    onselectpane: (pane: number) => void;
  } = $props();

  // The parent remounts this component for another worktree.
  // svelte-ignore state_referenced_locally
  const store = new AgentChatStore(project, worktree.id);
  onMount(() => store.connect());

  let terminalPresent = $derived(hasTerminalWindow(worktree));
  /** Desktop: the panel opens again whenever the window appears; the user can hide it meanwhile. */
  let terminalOpen = $derived.by(() => {
    void terminalPresent;
    return true;
  });
  /** Mobile: the tab picked, the chat or a pane; the chat while there is no window. */
  let pickedTab = $state<"chat" | number>("chat");
  let mobileTab = $derived(terminalPresent ? pickedTab : "chat");

  let agentLabel = $derived(worktree.agentLabel ?? "The agent");

  function selectPane(pane: number): void {
    pickedTab = pane;
    onselectpane(pane);
  }
</script>

{#if isMobile}
  <div class="{mobileTab === 'chat' ? 'flex' : 'hidden'} min-h-0 flex-1 flex-col">
    <AgentChatPanel {store} {agentLabel} />
  </div>
  {#if terminalPresent && mobileTab !== "chat"}
    {@render terminal(mobileTab)}
  {/if}
  {#if terminalPresent}
    <PaneBar
      activePane={mobileTab === "chat" ? -1 : mobileTab}
      panes={paneTabs(worktree.paneCount)}
      onselect={selectPane}
      chatActive={mobileTab === "chat"}
      onselectchat={() => (pickedTab = "chat")}
    />
  {/if}
{:else}
  <div class="flex min-h-0 flex-1 overflow-hidden">
    <AgentChatPanel {store} {agentLabel} autofocus />
    {#if terminalPresent}
      {#if terminalOpen}
        <div class="flex min-h-0 w-[45%] min-w-[20rem] flex-col border-l border-edge" data-testid="chat-terminal-panel">
          <div
            class="flex h-8 shrink-0 items-center justify-between border-b border-edge bg-topbar px-3 text-[11px] text-muted"
          >
            <span>Terminal</span>
            <button
              type="button"
              class="rounded px-1.5 py-0.5 hover:bg-hover hover:text-primary"
              title="Hide the terminal"
              aria-label="Hide the terminal"
              onclick={() => (terminalOpen = false)}>›</button
            >
          </div>
          {@render terminal(undefined)}
        </div>
      {:else}
        <button
          type="button"
          class="flex w-7 shrink-0 items-start justify-center border-l border-edge bg-topbar pt-2 text-[11px] text-muted hover:bg-hover hover:text-primary"
          title="Show the terminal"
          aria-label="Show the terminal"
          onclick={() => (terminalOpen = true)}
        >
          <span class="[writing-mode:vertical-rl]">‹ Terminal</span>
        </button>
      {/if}
    {/if}
  </div>
{/if}
