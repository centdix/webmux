<script lang="ts">
  import { ApiError } from "@webmux/api-contract";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import { topBarFrameClass } from "./TopBarButton.svelte";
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
    mobile = false,
    onswitched,
  }: {
    project: string;
    worktreeId: string;
    mode: AgentMode;
    /** Bigger touch targets. */
    mobile?: boolean;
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

<div class="{topBarFrameClass(mobile)} bg-hover/60 p-0.5" role="group" aria-label="Agent mode">
  {#each ["chat", "terminal"] as const as option (option)}
    <button
      type="button"
      class="inline-flex items-center justify-center rounded-md transition-colors disabled:cursor-not-allowed {mobile
        ? 'w-9'
        : 'w-7'} {mode === option ? 'bg-accent/20 text-accent' : 'text-muted hover:text-primary'}"
      aria-pressed={mode === option}
      aria-label={labels[option]}
      disabled={switching}
      title={`Drive the agent from the ${option === "chat" ? "web chat" : "terminal"}`}
      onclick={() => select(option)}
    >
      <svg
        width={mobile ? 15 : 13}
        height={mobile ? 15 : 13}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        {#if option === "chat"}
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        {:else}
          <path d="m4 17 6-6-6-6M12 19h8" />
        {/if}
      </svg>
    </button>
  {/each}
</div>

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
