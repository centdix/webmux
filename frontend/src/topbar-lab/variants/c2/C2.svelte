<script lang="ts">
  import Icon from "../../Icon.svelte";
  import Popover from "../../Popover.svelte";
  import NotificationItem from "../../../lib/NotificationItem.svelte";
  import type { VariantProps } from "../../types";
  import MenuRow from "../tabs/MenuRow.svelte";
  import StatusOrb from "../tabs/StatusOrb.svelte";
  import { surfacesOf, type Surface } from "../tabs/surfaces";
  import ActionButton from "./ActionButton.svelte";
  import ModeToggle from "./ModeToggle.svelte";

  let { worktree, mobile, linkedRepos, notifications, unreadCount, act }: VariantProps = $props();

  /** Desktop: as many buttons as fit inline (measured), the rest behind "+N". */
  const MORE_WIDTH = 44;
  let row = $state<HTMLDivElement>();
  let measureRow = $state<HTMLDivElement>();
  let fitCount = $state(Infinity);

  function fit(): void {
    if (!row || !measureRow) return;
    const avail = row.clientWidth - 24;
    const widths = [...measureRow.children].map((el) => (el as HTMLElement).offsetWidth + 2);
    const total = widths.reduce((a, b) => a + b, 0);
    if (total <= avail) {
      fitCount = widths.length;
      return;
    }
    let used = MORE_WIDTH;
    let n = 0;
    while (n < widths.length && used + widths[n] <= avail) used += widths[n++];
    fitCount = n;
  }

  $effect(() => {
    if (!row) return;
    const ro = new ResizeObserver(fit);
    ro.observe(row);
    return () => ro.disconnect();
  });
  $effect(() => {
    void rest;
    requestAnimationFrame(fit);
  });

  let items = $derived(surfacesOf(worktree, linkedRepos).filter((s) => s.group !== "agent"));
  let artifacts = $derived(items.find((s) => s.id === "artifacts"));
  let rest = $derived(items.filter((s) => s.id !== "artifacts"));
  let inline = $derived(mobile ? rest : rest.slice(0, fitCount));
  let overflow = $derived(mobile ? [] : rest.slice(fitCount));
  let prRefs = $derived(rest.filter((s) => s.id.startsWith("pr:")).map((s) => s.label));

  let title = $derived(worktree.label ?? worktree.branch);
  let agentLine = $derived.by(() => {
    const who = worktree.agentLabel ?? "Agent";
    if (worktree.agentWaiting || worktree.agent === "waiting") return `${who} is waiting for you`;
    if (worktree.agent === "working") return `${who} working · ${worktree.elapsed}`;
    return `${who} idle`;
  });

  function run(item: Surface): void {
    if (item.id.startsWith("pr:")) act(`Open PR ${item.label} on GitHub`);
    else if (item.id === "changes") act("Open diff");
    else if (item.id.startsWith("svc:")) act(`Open ${item.label}${item.meta ?? ""}`);
    else act("Artifacts");
  }

  // Strip fades (mobile): only on the side that has more to scroll.
  let scroller = $state<HTMLDivElement>();
  let fadeStart = $state(false);
  let fadeEnd = $state(false);
  function updateFades(): void {
    if (!scroller) return;
    fadeStart = scroller.scrollLeft > 2;
    fadeEnd = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 2;
  }
  $effect(() => {
    void rest;
    requestAnimationFrame(updateFades);
  });
  let mask = $derived(
    `linear-gradient(to right, ${fadeStart ? "transparent" : "black"} 0, black 20px, black calc(100% - 20px), ${fadeEnd ? "transparent" : "black"} 100%)`,
  );

  const iconBtn =
    "relative inline-flex shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-primary";
  let iconSize = $derived(mobile ? "h-10 w-10" : "h-8 w-8");
</script>

<header class="border-b border-edge bg-topbar">
  <div class="flex min-w-0 items-center gap-2 {mobile ? 'px-1.5 py-1.5' : 'h-14 px-4'}">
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

    <!-- Identity (C's block) -->
    <div class="flex min-w-0 items-center gap-2.5 {mobile ? 'flex-1' : 'max-w-[36%] shrink'}">
      <StatusOrb agent={worktree.agent} waiting={worktree.agentWaiting} />
      <div class="flex min-w-0 flex-col">
        <div class="flex min-w-0 items-center gap-2">
          <button
            type="button"
            class="group/title flex min-w-0 items-center gap-1.5 text-left"
            title="Rename"
            onclick={() => act("Edit label")}
          >
            <span class="truncate text-[15px] font-semibold tracking-[-0.01em] text-primary">{title}</span>
            {#if !mobile}<Icon
                name="edit"
                size={12}
                class="text-muted opacity-0 transition-opacity group-hover/title:opacity-100"
              />{/if}
          </button>
          {#if worktree.archived}
            <span class="shrink-0 rounded-full border border-edge px-2 py-px text-[10.5px] font-medium text-muted"
              >Archived</span
            >
          {/if}
          {#if worktree.linearIssue && !mobile}
            <button
              type="button"
              class="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-hover px-2 py-px text-[10.5px] font-medium text-primary hover:bg-active"
              title={worktree.linearIssue.state.name}
              onclick={() => act(`Open ${worktree.linearIssue?.identifier}`)}
            >
              <span class="h-1.5 w-1.5 rounded-full" style="background:{worktree.linearIssue.state.color}"></span>
              {worktree.linearIssue.identifier}
            </button>
          {/if}
        </div>
        <div class="flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted">
          {#if !mobile && worktree.label}
            <button
              type="button"
              class="inline-flex min-w-0 items-center gap-1 font-mono hover:text-primary"
              title="Copy branch"
              onclick={() => act("Copy branch")}
            >
              <Icon name="branch" size={11} />
              <span class="truncate">{worktree.branch}</span>
            </button>
            <span class="shrink-0 opacity-50">·</span>
          {/if}
          <span class="truncate {worktree.agentWaiting ? 'text-warning' : ''}">{agentLine}</span>
        </div>
      </div>
    </div>

    <!-- Buttons inline (desktop) -->
    {#if !mobile}
      <div bind:this={row} class="relative flex min-w-0 flex-1 items-center gap-0.5 pl-3">
        <div bind:this={measureRow} class="pointer-events-none invisible absolute flex gap-0.5" aria-hidden="true">
          {#each rest as item (item.id)}<ActionButton {item} {mobile} onclick={() => {}} />{/each}
        </div>
        {#if rest.length > 0}<span class="mr-2 h-5 w-px shrink-0 bg-edge"></span>{/if}
        {#each inline as item (item.id)}
          <ActionButton {item} {mobile} onclick={() => run(item)} />
        {/each}
        {#if overflow.length > 0}
          <Popover width="15rem" align="left">
            {#snippet trigger(toggle)}
              <button
                type="button"
                class="inline-flex h-8 shrink-0 items-center rounded-lg px-2 text-[12.5px] font-medium text-muted hover:bg-hover hover:text-primary"
                title="{overflow.length} more"
                onclick={toggle}>+{overflow.length}</button
              >
            {/snippet}
            {#snippet children(close)}
              <div class="flex flex-col p-1.5">
                {#each overflow as item (item.id)}
                  <ActionButton
                    {item}
                    {mobile}
                    full
                    onclick={() => {
                      run(item);
                      close();
                    }}
                  />
                {/each}
              </div>
            {/snippet}
          </Popover>
        {/if}
      </div>
    {/if}

    <!-- Right: artifacts, mode switch, bell, ⋯ -->
    <div class="flex shrink-0 items-center gap-0.5">
      {#if artifacts && !mobile}
        <ActionButton item={artifacts} {mobile} onclick={() => run(artifacts)} />
      {/if}
      {#if worktree.agentMode}
        <span class="px-1.5"><ModeToggle mode={worktree.agentMode} onswitch={(m) => act(`Switch to ${m}`)} /></span>
      {/if}
      <Popover width="20rem">
        {#snippet trigger(toggle)}
          <button
            type="button"
            class="{iconBtn} {iconSize}"
            aria-label="Notifications"
            title="Notifications"
            onclick={toggle}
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
          {@const pick = (label: string) => {
            act(label);
            close();
          }}
          <div class="flex max-h-[26rem] flex-col overflow-y-auto p-1.5" role="menu">
            <div class="truncate px-2.5 pt-1 pb-1.5 font-mono text-[11px] text-muted">{worktree.branch}</div>
            <MenuRow {mobile} icon="edit" label="Rename" onclick={() => pick("Edit label")} />
            <MenuRow {mobile} icon="copy" label="Copy branch" onclick={() => pick("Copy branch")} />
            <MenuRow {mobile} icon="code" label="Open in VS Code" onclick={() => pick("Open in VS Code")} />
            {#if mobile}
              <MenuRow {mobile} icon="files" label="Artifacts" onclick={() => pick("Artifacts")} />
            {/if}
            {#if mobile && worktree.linearIssue}
              <MenuRow
                {mobile}
                icon="external"
                label="Open in Linear"
                hint={worktree.linearIssue.identifier}
                onclick={() => pick("Open Linear")}
              />
            {/if}
            {#if prRefs.length > 0}
              <div class="my-1 h-px bg-edge"></div>
              {#each prRefs as ref (ref)}
                <MenuRow {mobile} icon="check" label="CI checks" hint={ref} onclick={() => pick(`CI checks ${ref}`)} />
                <MenuRow {mobile} icon="comment" label="Comments" hint={ref} onclick={() => pick(`Comments ${ref}`)} />
              {/each}
            {/if}
            <div class="my-1 h-px bg-edge"></div>
            {#if worktree.mux === "✓"}
              <MenuRow {mobile} icon="power" label="Close window" onclick={() => pick("Close")} />
            {/if}
            <MenuRow
              {mobile}
              icon={worktree.archived ? "restore" : "archive"}
              label={worktree.archived ? "Restore" : "Archive"}
              onclick={() => pick(worktree.archived ? "Restore" : "Archive")}
            />
            <MenuRow {mobile} icon="trash" label="Remove worktree…" danger onclick={() => pick("Remove")} />
            <div class="my-1 h-px bg-edge"></div>
            <MenuRow {mobile} icon="gear" label="Settings" onclick={() => pick("Settings")} />
          </div>
        {/snippet}
      </Popover>
    </div>
  </div>

  <!-- Mobile: buttons as a scrollable strip -->
  {#if mobile && rest.length > 0}
    <div
      bind:this={scroller}
      onscroll={updateFades}
      class="c2-strip flex items-center gap-1 overflow-x-auto px-2 pb-1.5"
      style="mask-image:{mask};-webkit-mask-image:{mask}"
    >
      {#each rest as item (item.id)}
        <ActionButton {item} {mobile} onclick={() => run(item)} />
      {/each}
    </div>
  {/if}
</header>

<style>
  .c2-strip {
    scrollbar-width: none;
  }
  .c2-strip::-webkit-scrollbar {
    display: none;
  }
</style>
