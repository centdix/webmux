<script lang="ts">
  import { ApiError } from "@webmux/api-contract";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import { setWorktreeAgentMode } from "./api";
  import { getToastController } from "./toast-context";
  import type { AgentMode } from "./types";
  import { errorMessage } from "./utils";

  /** Chat / Terminal switch of a worktree's agent. The server refuses (409) while a turn or the
   *  agent runs; the user then confirms "interrupt and switch". */
  let {
    project,
    worktreeId,
    mode,
    compact = false,
    onswitched,
  }: {
    project: string;
    worktreeId: string;
    mode: AgentMode;
    compact?: boolean;
    onswitched: (mode: AgentMode) => void;
  } = $props();

  const toast = getToastController();

  let switching = $state(false);
  let confirmTarget = $state<AgentMode | null>(null);

  const labels = { chat: "Chat", terminal: "Terminal" };

  async function request(target: AgentMode, interrupt: boolean): Promise<void> {
    switching = true;
    try {
      await setWorktreeAgentMode(project, worktreeId, interrupt ? { mode: target, interrupt: true } : { mode: target });
      confirmTarget = null;
      onswitched(target);
    } catch (error) {
      if (!interrupt && error instanceof ApiError && error.status === 409) {
        confirmTarget = target;
      } else {
        confirmTarget = null;
        toast.error(`Failed to switch to ${labels[target].toLowerCase()} mode`, errorMessage(error));
      }
    } finally {
      switching = false;
    }
  }

  function select(target: AgentMode): void {
    if (target === mode || switching) return;
    void request(target, false);
  }
</script>

{#if compact}
  {@const target = mode === "chat" ? "terminal" : "chat"}
  <button
    type="button"
    class="shrink-0 rounded-md border border-edge px-2 py-1 text-[11px] font-medium text-primary hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
    aria-label={`Switch to ${labels[target].toLowerCase()}`}
    title={`Switch to ${labels[target].toLowerCase()}`}
    disabled={switching}
    onclick={() => select(target)}
  >
    {target === "chat" ? "Chat" : "Term"}
  </button>
{:else}
  <div class="flex shrink-0 rounded-md border border-edge p-0.5" role="group" aria-label="Agent mode">
    {#each ["chat", "terminal"] as const as option (option)}
      <button
        type="button"
        class="rounded px-2 py-0.5 text-[11px] font-medium disabled:cursor-not-allowed {mode === option
          ? 'bg-accent text-white'
          : 'text-muted hover:text-primary hover:bg-hover'}"
        aria-pressed={mode === option}
        disabled={switching}
        title={`Drive the agent from the ${option === "chat" ? "web chat" : "terminal"}`}
        onclick={() => select(option)}
      >
        {labels[option]}
      </button>
    {/each}
  </div>
{/if}

{#if confirmTarget}
  <ConfirmDialog
    message={`The agent is working. Interrupt it and switch to ${labels[confirmTarget].toLowerCase()} mode?`}
    confirmLabel="Interrupt and switch"
    loading={switching}
    onconfirm={() => {
      if (confirmTarget) void request(confirmTarget, true);
    }}
    oncancel={() => (confirmTarget = null)}
  />
{/if}
