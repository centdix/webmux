<script lang="ts">
  import Icon from "../../Icon.svelte";
  import Popover from "../../Popover.svelte";
  import NotificationItem from "../../../lib/NotificationItem.svelte";
  import type { VariantProps } from "../../types";
  import MenuRow from "../tabs/MenuRow.svelte";
  import StatusOrb from "../tabs/StatusOrb.svelte";
  import { TONE_BG, type Tone } from "../tabs/surfaces";
  import Chip from "./Chip.svelte";
  import GhostBtn from "./GhostBtn.svelte";
  import ModeFlip from "./ModeFlip.svelte";
  import { prChips } from "./chips";

  let { worktree, mobile, linkedRepos, notifications, unreadCount, act }: VariantProps = $props();

  let title = $derived(worktree.label ?? worktree.branch);
  let agentLine = $derived.by(() => {
    const who = worktree.agentLabel ?? "Agent";
    if (worktree.agentWaiting || worktree.agent === "waiting") return `${who} is waiting for you`;
    if (worktree.agent === "working") return `${who} working · ${worktree.elapsed}`;
    return `${who} idle`;
  });

  let chips = $derived(prChips(worktree.prs, linkedRepos));
  let services = $derived(worktree.services.filter((s) => s.running && s.port));

  const TINT: Record<Tone, string> = {
    accent: "bg-accent/10 text-accent",
    success: "bg-success/10 text-success",
    danger: "bg-danger/10 text-danger",
    warning: "bg-warning/10 text-warning",
    muted: "bg-muted/10 text-muted",
    merged: "bg-merged/10 text-merged",
  };
  const NEUTRAL = "bg-hover text-primary";

  let scroller = $state<HTMLDivElement>();
  let fadeStart = $state(false);
  let fadeEnd = $state(false);
  function measure(): void {
    if (!scroller) return;
    fadeStart = scroller.scrollLeft > 2;
    fadeEnd = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 2;
  }
  $effect(() => {
    void chips;
    void services;
    void mobile;
    measure();
  });
  let mask = $derived(
    `linear-gradient(to right, ${fadeStart ? "transparent" : "black"} 0, black 24px, black calc(100% - 24px), ${fadeEnd ? "transparent" : "black"} 100%)`,
  );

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
          <span class="shrink-0 truncate {worktree.agentWaiting ? 'text-warning' : ''}">{agentLine}</span>
        </div>
      </div>
    </div>

    <div class="flex shrink-0 items-center gap-0.5">
      {#if worktree.agentMode}
        <span class={mobile ? "mr-0.5" : "mr-1.5"}>
          <ModeFlip mode={worktree.agentMode} {mobile} onflip={(next) => act(`Switch to ${next}`)} />
        </span>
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

  <!-- Status chips: each one does its thing directly -->
  <div
    bind:this={scroller}
    onscroll={measure}
    class="chip-row flex items-center gap-1.5 {mobile ? 'overflow-x-auto px-2 pb-2' : 'flex-wrap px-4 pb-2.5'}"
    style={mobile ? `mask-image:${mask};-webkit-mask-image:${mask}` : undefined}
  >
    {#each chips as c (c.ref)}
      <span class="inline-flex shrink-0 items-center gap-0.5">
        <Chip tint={TINT[c.tone]} {mobile} title="Open {c.ref} on GitHub" onclick={() => act(`Open PR ${c.ref}`)}>
          {#if c.pulse}
            <span class="relative inline-flex h-1.5 w-1.5">
              <span class="pulse absolute inset-0 rounded-full {TONE_BG[c.tone]}"></span>
              <span class="relative h-1.5 w-1.5 rounded-full {TONE_BG[c.tone]}"></span>
            </span>
          {:else}
            <Icon name={c.icon} size={13} />
          {/if}
          <span class="font-mono text-[11.5px]">{c.ref}</span>
          <span class="opacity-50">·</span>
          <span>{mobile ? c.short : c.word}</span>
          {#if !mobile}<Icon name="external" size={11} class="opacity-60" />{/if}
        </Chip>
        {#if c.ciButton}
          <GhostBtn
            {mobile}
            title={c.ciButton === "failed" ? `CI checks of ${c.ref} (failed)` : `CI checks of ${c.ref} (running)`}
            tone={c.ciButton === "failed" ? "text-danger" : "text-muted"}
            onclick={() => act(`CI checks of ${c.ref}`)}
          >
            <span class="h-1.5 w-1.5 rounded-full {c.ciButton === 'failed' ? 'bg-danger' : 'bg-warning'}"></span>
            <span>CI</span>
          </GhostBtn>
        {/if}
        {#if c.pr.comments.length > 0}
          <GhostBtn
            {mobile}
            title="{c.pr.comments.length} comments on {c.ref}"
            onclick={() => act(`Comments of ${c.ref}`)}
          >
            <Icon name="comment" size={12} />
            <span>{c.pr.comments.length}</span>
          </GhostBtn>
        {/if}
      </span>
    {/each}

    {#if chips.length > 0 && (worktree.dirty || worktree.unpushed || services.length > 0)}
      <span class="mx-1 h-4 w-px shrink-0 bg-edge"></span>
    {/if}

    {#if worktree.dirty || worktree.unpushed}
      <Chip
        tint={TINT.warning}
        {mobile}
        title={worktree.dirty ? "Uncommitted changes — open diff" : "Unpushed commits — open diff"}
        onclick={() => act("Open diff")}
      >
        <span class="font-mono">{worktree.dirty ? "±" : "↑"}</span>
        {worktree.dirty ? (mobile ? "Changes" : "Uncommitted") : "Unpushed"}
      </Chip>
    {/if}

    {#each services as svc (svc.name)}
      <Chip tint={NEUTRAL} {mobile} title="Open {svc.name} preview" onclick={() => act(`Open ${svc.name} preview`)}>
        <span class="h-1.5 w-1.5 rounded-full bg-success"></span>
        {svc.name}
        {#if !mobile}<span class="font-mono text-[11px] text-muted">:{svc.port}</span>{/if}
      </Chip>
    {/each}

    <Chip tint={NEUTRAL} {mobile} title="Plans and reports the agent wrote" onclick={() => act("Artifacts")}>
      <Icon name="files" size={13} class="text-muted" />
      Artifacts
    </Chip>
  </div>
</header>

<style>
  .chip-row {
    scrollbar-width: none;
  }
  .chip-row::-webkit-scrollbar {
    display: none;
  }
  .pulse {
    animation: pulse 1.6s cubic-bezier(0, 0, 0.2, 1) infinite;
  }
  @keyframes pulse {
    75%,
    100% {
      transform: scale(2.4);
      opacity: 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .pulse {
      animation: none;
    }
  }
</style>
