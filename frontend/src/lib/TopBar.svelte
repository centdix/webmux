<script lang="ts">
  import type { WorktreeInfo, AppNotification, PrEntry, LinkedRepoInfo, IdeKind, WorktreeArtifact } from "./types";
  import NotificationItem from "./NotificationItem.svelte";
  import AgentModeToggle from "./AgentModeToggle.svelte";
  import ArtifactsMenu from "./ArtifactsMenu.svelte";
  import MenuItem from "./MenuItem.svelte";
  import TopBarActions from "./TopBarActions.svelte";
  import TopBarButton from "./TopBarButton.svelte";
  import TopBarMenu from "./TopBarMenu.svelte";
  import WorktreeStatusGlyph from "./WorktreeStatusGlyph.svelte";
  import { createCopyFeedback } from "./copyFeedback.svelte";
  import { ideLabel, makeIdeUrl } from "./utils";
  import { notificationKey } from "./worktree-ref";
  import { attentionLabel, attentionOf } from "./worktree-status";

  let {
    name,
    worktree,
    sshHost,
    ide,
    linkedRepos = [],
    isMobile = false,
    notificationHistory = [],
    unreadCount = 0,
    notificationPermission = "unsupported",
    onenablenotifications,
    ontogglesidebar,
    onclose,
    onarchive,
    onremove,
    oneditlabel,
    onsettings,
    onCiClick,
    onReviewsClick,
    ondirtyclick,
    onbellopen,
    onnotificationselect,
    onartifactselect,
    onagentmodeswitched,
    archiving = false,
  }: {
    name: string | null;
    worktree: WorktreeInfo | undefined;
    sshHost: string;
    ide: IdeKind;
    linkedRepos?: LinkedRepoInfo[];
    isMobile?: boolean;
    notificationHistory?: AppNotification[];
    unreadCount?: number;
    notificationPermission?: NotificationPermission | "unsupported";
    onenablenotifications?: () => void;
    ontogglesidebar?: () => void;
    onclose: () => void;
    onarchive: () => void;
    onremove: () => void;
    oneditlabel?: () => void;
    onsettings: () => void;
    onCiClick: (pr: PrEntry) => void;
    onReviewsClick: (pr: PrEntry) => void;
    ondirtyclick?: () => void;
    onbellopen?: () => void;
    onnotificationselect?: (notification: AppNotification) => void;
    onartifactselect?: (artifact: WorktreeArtifact) => void;
    onagentmodeswitched?: () => void;
    archiving?: boolean;
  } = $props();

  let artifactRevision = $derived(
    notificationHistory.find(
      (n) => n.type === "artifact_added" && n.project === worktree?.project && n.worktreeId === worktree?.id,
    )?.id ?? null,
  );
  let bellOpen = $state(false);
  let moreOpen = $state(false);
  const copied = createCopyFeedback<"branch">();

  const NO_NOTIFIED: ReadonlySet<string> = new Set();
  let attention = $derived(worktree ? attentionOf(worktree, NO_NOTIFIED) : null);
  let headerName = $derived(worktree?.label ?? name);
  let ideUrl = $derived(makeIdeUrl(worktree?.dir, sshHost, ide));
  let linkedIdeLinks = $derived(
    linkedRepos
      .map((lr) => ({ alias: lr.alias, url: makeIdeUrl(lr.dir && name ? `${lr.dir}/${name}` : null, sshHost, ide) }))
      .filter((link): link is { alias: string; url: string } => link.url !== null),
  );

  function runMenu(action: (() => void) | undefined): void {
    moreOpen = false;
    action?.();
  }
</script>

{#snippet actions(mobile: boolean)}
  {#if worktree}
    <TopBarActions
      {worktree}
      {mobile}
      {artifactRevision}
      {ideUrl}
      {ondirtyclick}
      {onCiClick}
      {onReviewsClick}
      {onartifactselect}
    />
  {/if}
{/snippet}

<header class="bg-topbar border-b border-edge">
  <div class="flex h-12 items-center gap-2 {isMobile ? 'px-1.5' : 'px-4'}">
    {#if isMobile && ontogglesidebar}
      <TopBarButton mobile onclick={ontogglesidebar} title="Toggle sidebar" aria-label="Toggle sidebar">
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="M3 6h18M3 12h18M3 18h18" />
        </svg>
      </TopBarButton>
    {/if}

    <!-- Identity: the name shrinks last on mobile; on desktop it shrinks before the actions, down to 200px. -->
    <div class="flex items-start gap-2 {isMobile ? 'min-w-0 flex-1' : 'min-w-[200px] shrink-[4]'}">
      {#if worktree && attention}
        <span class="flex h-5 items-center" title={attentionLabel(attention, worktree)}
          ><WorktreeStatusGlyph {attention} /></span
        >
      {/if}
      <div class="flex min-w-0 flex-col leading-tight">
        <div class="flex h-5 min-w-0 items-center gap-2">
          {#if worktree && oneditlabel}
            <button
              type="button"
              class="group/title flex min-w-0 items-center gap-1.5 bg-transparent border-none p-0 text-left cursor-pointer"
              aria-label="Edit workspace label"
              onclick={oneditlabel}
            >
              <span class="truncate text-[15px] font-semibold text-primary" title={headerName ?? undefined}
                >{headerName}</span
              >
              <svg
                class="shrink-0 text-muted opacity-0 transition-opacity group-hover/title:opacity-100"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
            </button>
          {:else}
            <span
              class="truncate text-[15px] font-semibold {worktree ? 'text-primary' : 'text-muted'}"
              title={headerName ?? undefined}>{headerName ?? "Select a worktree"}</span
            >
          {/if}
          {#if worktree?.archived}
            <span class="shrink-0 rounded-full border border-edge px-2 py-px text-[10.5px] font-medium text-muted"
              >Archived</span
            >
          {/if}
        </div>
        {#if !isMobile && worktree?.label && name}
          <button
            type="button"
            class="inline-flex min-w-0 max-w-full items-center gap-1 self-start overflow-hidden bg-transparent border-none p-0 font-mono text-[11px] text-muted cursor-pointer hover:text-primary"
            title={copied.isCopied("branch") ? "Copied" : "Copy branch"}
            onclick={() => copied.copy("branch", name)}
          >
            <svg
              class="shrink-0"
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <circle cx="6" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="6" r="3" /><path
                d="M6 9v6M18 9a9 9 0 0 1-9 9"
              />
            </svg>
            <span class="truncate">{copied.isCopied("branch") ? "copied" : name}</span>
          </button>
        {/if}
      </div>
    </div>

    {#if !isMobile && worktree}
      <div class="ml-2 flex min-w-0 items-center">{@render actions(false)}</div>
    {/if}
    {#if !isMobile}
      <div class="flex-1"></div>
    {/if}

    <div class="flex shrink-0 items-center gap-1">
      {#if !isMobile && worktree && onartifactselect}
        <ArtifactsMenu
          project={worktree.project}
          worktreeId={worktree.id}
          worktreeDir={worktree.dir}
          revision={artifactRevision}
          showLabel
          onselect={onartifactselect}
        />
      {/if}
      {#if worktree?.agentMode && !worktree.creating && onagentmodeswitched}
        {#key worktree.id}
          <AgentModeToggle
            project={worktree.project}
            worktreeId={worktree.id}
            mode={worktree.agentMode}
            mobile={isMobile}
            onswitched={onagentmodeswitched}
          />
        {/key}
      {/if}

      <TopBarMenu
        title="Notifications"
        mobile={isMobile}
        bind:open={bellOpen}
        onopen={onbellopen}
        badge={unreadCount > 0
          ? { text: unreadCount > 9 ? "9+" : String(unreadCount), class: "bg-accent text-white" }
          : null}
      >
        {#snippet icon()}
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
            <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
          </svg>
        {/snippet}
        {#if notificationPermission === "default"}
          <div class="p-1 border-b border-edge">
            <MenuItem onclick={() => onenablenotifications?.()}>Enable desktop notifications</MenuItem>
          </div>
        {:else if notificationPermission === "denied"}
          <p class="px-3 py-2 text-[11px] text-muted border-b border-edge">
            Desktop notifications are blocked. Allow them in your browser's site settings.
          </p>
        {/if}
        {#if notificationHistory.length === 0}
          <div class="px-3 py-4 text-xs text-muted text-center">No notifications yet</div>
        {:else}
          <ul class="list-none max-h-64 overflow-y-auto">
            {#each notificationHistory as n (notificationKey(n))}
              <li>
                <button
                  type="button"
                  class="w-full px-3 py-2 text-left bg-transparent border-none text-inherit cursor-pointer hover:bg-hover flex items-center gap-2"
                  onclick={() => {
                    if (n.url) window.open(n.url, "_blank", "noopener,noreferrer");
                    onnotificationselect?.(n);
                    bellOpen = false;
                  }}
                >
                  <NotificationItem notification={n} showTimestamp />
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </TopBarMenu>

      <TopBarMenu title={worktree ? "Worktree" : "Menu"} mobile={isMobile} bind:open={moreOpen}>
        {#snippet icon()}
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" />
          </svg>
        {/snippet}
        <div class="flex flex-col p-1">
          {#if worktree}
            {#if oneditlabel}
              <MenuItem onclick={() => runMenu(oneditlabel)}>Rename</MenuItem>
            {/if}
            {#if name}
              <MenuItem onclick={() => runMenu(() => copied.copy("branch", name))}>Copy branch name</MenuItem>
            {/if}
            {#if isMobile && ideUrl}
              <MenuItem href={ideUrl} onclick={() => (moreOpen = false)}>Open in {ideLabel(ide)}</MenuItem>
            {/if}
            {#each linkedIdeLinks as link (link.alias)}
              <MenuItem href={link.url} onclick={() => (moreOpen = false)}
                >Open {link.alias} in {ideLabel(ide)}</MenuItem
              >
            {/each}
            {#if worktree.linearIssue}
              {@const issue = worktree.linearIssue}
              <MenuItem onclick={() => runMenu(() => window.open(issue.url, "_blank", "noopener,noreferrer"))}>
                Open {issue.identifier} in Linear
              </MenuItem>
            {/if}
            <div class="my-1 h-px bg-edge"></div>
            {#if worktree.mux === "✓"}
              <MenuItem onclick={() => runMenu(onclose)}>Close window</MenuItem>
            {/if}
            <MenuItem disabled={archiving || worktree.creating} onclick={() => runMenu(onarchive)}>
              {worktree.archived ? "Restore" : "Archive"}
            </MenuItem>
            <MenuItem danger onclick={() => runMenu(onremove)}>Remove worktree…</MenuItem>
            <div class="my-1 h-px bg-edge"></div>
          {/if}
          <MenuItem onclick={() => runMenu(onsettings)}>Settings</MenuItem>
        </div>
      </TopBarMenu>
    </div>
  </div>

  {#if isMobile && worktree}
    <div class="flex h-12 items-center px-1.5"><div class="min-w-0 flex-1">{@render actions(true)}</div></div>
  {/if}
</header>
