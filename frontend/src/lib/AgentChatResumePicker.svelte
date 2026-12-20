<script lang="ts">
  import { onMount } from "svelte";
  import ContextMenu from "./ContextMenu.svelte";
  import MenuItem from "./MenuItem.svelte";
  import { pastSessionLabel } from "./agent-chat";
  import type { AgentChatSessionListResponse } from "./types";
  import { errorMessage, timeAgo } from "./utils";

  /** `/resume`: the agent's past sessions in the worktree, newest first, to reopen one. */
  let {
    x,
    y,
    load,
    onresume,
    onclose,
  }: {
    /** Viewport point of the picker's bottom-left corner. */
    x: number;
    y: number;
    load: () => Promise<AgentChatSessionListResponse>;
    onresume: (sessionId: string) => void;
    onclose: () => void;
  } = $props();

  let list = $state<AgentChatSessionListResponse | null>(null);
  let error = $state<string | null>(null);

  onMount(() => {
    load()
      .then((response) => {
        list = response;
      })
      .catch((err: unknown) => {
        error = errorMessage(err);
      });
  });
</script>

<!-- Remounted once loaded: the menu places itself (above `y`) and focuses its first item on mount. -->
{#key list === null && error === null}
  <ContextMenu {x} {y} above label="Resume a session" {onclose}>
    <div class="w-60 max-w-full">
      {#if error}
        <p class="px-2 py-1.5 text-xs text-danger" role="alert">{error}</p>
      {:else if !list}
        <p class="px-2 py-1.5 text-xs text-muted">Loading sessions…</p>
      {:else if !list.supported}
        <p class="px-2 py-1.5 text-xs text-muted">This agent can't list past sessions</p>
      {:else if list.sessions.length === 0}
        <p class="px-2 py-1.5 text-xs text-muted">No past sessions</p>
      {:else}
        {#each list.sessions as session (session.sessionId)}
          <MenuItem checked={session.current} disabled={session.current} onclick={() => onresume(session.sessionId)}>
            <span class="flex items-baseline gap-2">
              <span class="min-w-0 flex-1 truncate">{pastSessionLabel(session)}</span>
              <span class="shrink-0 text-[10px] text-muted">
                {session.current ? "current" : session.updatedAt ? timeAgo(session.updatedAt) : ""}
              </span>
            </span>
          </MenuItem>
        {/each}
      {/if}
    </div>
  </ContextMenu>
{/key}
