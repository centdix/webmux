<script lang="ts">
  import Icon from "../../Icon.svelte";
  import Popover from "../../Popover.svelte";
  import NotificationItem from "../../../lib/NotificationItem.svelte";
  import type { VariantProps } from "../../types";
  import type { AgentMode } from "../../../lib/types";
  import MenuRow from "../tabs/MenuRow.svelte";
  import StatusOrb from "../tabs/StatusOrb.svelte";
  import ActionRow from "./ActionRow.svelte";
  import ModeIcons from "./ModeIcons.svelte";

  let { worktree, mobile, linkedRepos, notifications, unreadCount, act }: VariantProps = $props();

  let pickedMode = $state<AgentMode | null>(null);
  let mode = $derived(worktree.agentMode === null ? null : (pickedMode ?? worktree.agentMode));

  let title = $derived(worktree.label ?? worktree.branch);
  let agentLine = $derived.by(() => {
    const who = worktree.agentLabel ?? "Agent";
    if (worktree.agentWaiting || worktree.agent === "waiting") return `${who} is waiting for you`;
    if (worktree.agent === "working") return `${who} working · ${worktree.elapsed}`;
    return `${who} idle`;
  });

  function switchMode(next: AgentMode): void {
    if (next === mode) return;
    pickedMode = next;
    act(`Switch to ${next}`);
  }

  const iconBtn =
    "relative inline-flex shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-primary";
  let iconSize = $derived(mobile ? "h-10 w-10" : "h-8 w-8");
</script>

<header class="border-b border-edge bg-topbar">
  <!-- Identity line -->
  <div class="flex min-w-0 items-center gap-2 {mobile ? 'px-1.5 pt-1.5 pb-1' : 'px-4 pt-3 pb-2'}">
    {#if mobile}
      <button
        type="button"
        class="{iconBtn} {iconSize}"
        aria-label="Toggle sidebar"
        onclick={() => act("Toggle sidebar")}
      >
        <Icon name="menu" size={18} />
      </button>
    {/if}

    <div class="flex min-w-0 flex-1 items-center gap-2.5">
      <StatusOrb agent={worktree.agent} waiting={worktree.agentWaiting} />
      <div class="flex min-w-0 flex-1 flex-col">
        <div class="flex min-w-0 items-center gap-2">
          <button
            type="button"
            class="group/title flex min-w-0 items-center gap-1.5 rounded-md text-left"
            title="Rename"
            onclick={() => act("Edit label")}
          >
            <span
              class="truncate font-semibold tracking-[-0.01em] text-primary {mobile ? 'text-[15px]' : 'text-[15px]'}"
              >{title}</span
            >
            {#if !mobile}
              <Icon
                name="edit"
                size={12}
                class="text-muted opacity-0 transition-opacity group-hover/title:opacity-100"
              />
            {/if}
          </button>
          {#if worktree.archived}
            <span class="shrink-0 rounded-full border border-edge px-2 py-px text-[10.5px] font-medium text-muted"
              >Archived</span
            >
          {/if}
          {#if worktree.linearIssue && !mobile}
            <a
              href={worktree.linearIssue.url}
              target="_blank"
              rel="noopener"
              class="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-2 py-px text-[10.5px] font-medium text-primary no-underline hover:bg-active"
              title={worktree.linearIssue.state.name}
              onclick={(e) => {
                e.preventDefault();
                act(`Open ${worktree.linearIssue?.identifier}`);
              }}
            >
              <span class="h-1.5 w-1.5 rounded-full" style="background:{worktree.linearIssue.state.color}"></span>
              {worktree.linearIssue.identifier}
            </a>
          {/if}
        </div>
        <div class="flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted">
          {#if !mobile && worktree.label}
            <button
              type="button"
              class="inline-flex min-w-0 items-center gap-1 rounded font-mono hover:text-primary"
              title="Copy branch"
              onclick={() => act("Copy branch")}
            >
              <Icon name="branch" size={11} />
              <span class="truncate">{worktree.branch}</span>
            </button>
            <span class="shrink-0 opacity-50">·</span>
          {/if}
          <span class="min-w-0 truncate {worktree.agentWaiting ? 'text-warning' : ''}">{agentLine}</span>
        </div>
      </div>
    </div>

    <div class="flex shrink-0 items-center gap-0.5">
      {#if mode}
        <div class={mobile ? "mr-0.5" : "mr-1.5"}><ModeIcons {mode} {mobile} onswitch={switchMode} /></div>
      {/if}
      <Popover width="20rem">
        {#snippet trigger(toggle)}
          <button
            type="button"
            class="{iconBtn} {iconSize}"
            aria-label="Notifications"
            title="Notifications"
            onclick={() => {
              toggle();
              act("Notifications");
            }}
          >
            <Icon name="bell" size={mobile ? 18 : 16} />
            {#if unreadCount > 0}
              <span class="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-accent ring-2 ring-topbar"></span>
            {/if}
          </button>
        {/snippet}
        {#snippet children(close)}
          <div class="flex items-center justify-between px-3.5 pt-3 pb-2">
            <span class="text-[13px] font-semibold text-primary">Notifications</span>
            {#if unreadCount > 0}<span class="rounded-full bg-accent/15 px-1.5 text-[10.5px] font-semibold text-accent"
                >{unreadCount} new</span
              >{/if}
          </div>
          <ul class="max-h-72 overflow-y-auto p-1.5 pt-0">
            {#each notifications as n (n.id)}
              <li>
                <button
                  type="button"
                  class="flex w-full items-center gap-2.5 rounded-md px-2 py-2 text-left hover:bg-hover"
                  onclick={() => {
                    act(n.message);
                    close();
                  }}
                >
                  <NotificationItem notification={n} showTimestamp />
                </button>
              </li>
            {:else}
              <li class="px-3 py-6 text-center text-xs text-muted">You're all caught up</li>
            {/each}
          </ul>
        {/snippet}
      </Popover>

      <Popover width={mobile ? "17rem" : "15rem"}>
        {#snippet trigger(toggle)}
          <button
            type="button"
            class="{iconBtn} {iconSize}"
            aria-label="Worktree actions"
            title="Worktree actions"
            onclick={toggle}
          >
            <Icon name="more" size={mobile ? 18 : 16} />
          </button>
        {/snippet}
        {#snippet children(close)}
          {@const run = (label: string) => {
            act(label);
            close();
          }}
          <div class="flex flex-col p-1.5" role="menu">
            <div class="truncate px-2.5 pt-1 pb-1.5 font-mono text-[11px] text-muted">{worktree.branch}</div>
            <MenuRow {mobile} icon="edit" label="Rename" onclick={() => run("Edit label")} />
            <MenuRow {mobile} icon="copy" label="Copy branch" onclick={() => run("Copy branch")} />
            <MenuRow {mobile} icon="code" label="Open in VS Code" onclick={() => run("Open in VS Code")} />
            {#if mobile && worktree.linearIssue}
              <MenuRow
                {mobile}
                icon="external"
                label="Open in Linear"
                hint={worktree.linearIssue.identifier}
                onclick={() => run("Open Linear")}
              />
            {/if}
            <div class="my-1 h-px bg-edge"></div>
            {#if worktree.mux === "✓"}
              <MenuRow {mobile} icon="power" label="Close window" onclick={() => run("Close")} />
            {/if}
            <MenuRow
              {mobile}
              icon={worktree.archived ? "restore" : "archive"}
              label={worktree.archived ? "Restore" : "Archive"}
              onclick={() => run(worktree.archived ? "Restore" : "Archive")}
            />
            <MenuRow {mobile} icon="trash" label="Remove worktree…" danger onclick={() => run("Remove")} />
            <div class="my-1 h-px bg-edge"></div>
            <MenuRow {mobile} icon="gear" label="Settings" onclick={() => run("Settings")} />
          </div>
        {/snippet}
      </Popover>
    </div>
  </div>

  <ActionRow {worktree} {linkedRepos} {mobile} {act} />
</header>
