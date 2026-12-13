<script lang="ts">
  import { tick } from "svelte";
  import type { PrEntry, WorktreeArtifact, WorktreeInfo } from "./types";
  import ArtifactsMenu from "./ArtifactsMenu.svelte";
  import IdeButton from "./IdeButton.svelte";
  import PrButton from "./PrButton.svelte";
  import ServicesMenu from "./ServicesMenu.svelte";

  /** The worktree's one-click actions: changes and PRs scroll sideways, services and the editor (artifacts on mobile) stay pinned. */
  let {
    worktree,
    mobile = false,
    artifactRevision,
    ideUrl = null,
    ondirtyclick,
    onCiClick,
    onReviewsClick,
    onartifactselect,
  }: {
    worktree: WorktreeInfo;
    mobile?: boolean;
    artifactRevision: number | null;
    /** Desktop only: on mobile the editor link lives in the worktree menu. */
    ideUrl?: string | null;
    ondirtyclick?: () => void;
    onCiClick: (pr: PrEntry) => void;
    onReviewsClick: (pr: PrEntry) => void;
    onartifactselect?: (artifact: WorktreeArtifact) => void;
  } = $props();

  // Main repo PRs first, then linked repos.
  let prs = $derived([...worktree.prs].sort((a, b) => Number(a.repo !== "") - Number(b.repo !== "")));
  let hasServices = $derived(worktree.services.some((svc) => svc.port));

  let scroller = $state<HTMLDivElement>();
  let fadeStart = $state(false);
  let fadeEnd = $state(false);
  function updateFades(): void {
    if (!scroller) return;
    fadeStart = scroller.scrollLeft > 2;
    fadeEnd = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 2;
  }
  $effect(() => {
    void worktree;
    void tick().then(updateFades);
  });
  let mask = $derived(
    `linear-gradient(to right, ${fadeStart ? "transparent" : "black"} 0, black 24px, black calc(100% - 24px), ${fadeEnd ? "transparent" : "black"} 100%)`,
  );
</script>

<svelte:window onresize={updateFades} />

<div class="flex min-w-0 items-center gap-1">
  <div
    bind:this={scroller}
    class="topbar-actions-scroll min-w-0 overflow-x-auto {mobile ? 'flex-1' : ''}"
    style="mask-image:{mask};-webkit-mask-image:{mask}"
    onscroll={updateFades}
  >
    <div class="flex w-max items-center gap-1">
      {#if worktree.dirty || worktree.unpushed}
        <button
          type="button"
          class="inline-flex shrink-0 items-center gap-1.5 rounded-lg font-medium whitespace-nowrap text-muted transition-colors hover:bg-hover hover:text-primary {mobile
            ? 'h-10 px-3 text-[13px]'
            : 'h-8 px-2.5 text-[12.5px]'}"
          title={worktree.dirty ? "Uncommitted changes — open diff" : "Unpushed commits — open diff"}
          onclick={ondirtyclick}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m16 18 6-6-6-6M8 6l-6 6 6 6" />
          </svg>
          Changes
          <span
            class="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[10px] leading-none font-semibold {worktree.dirty
              ? 'bg-warning/15 text-warning'
              : 'bg-accent/15 text-accent'}">{worktree.dirty ? "±" : "↑"}</span
          >
        </button>
      {/if}
      {#each prs as pr (`${pr.repo}#${pr.number}`)}
        <PrButton {pr} {mobile} {onCiClick} {onReviewsClick} />
      {/each}
    </div>
  </div>
  {#if hasServices}
    <ServicesMenu services={worktree.services} {mobile} />
  {/if}
  {#if !mobile && ideUrl}
    <IdeButton url={ideUrl} />
  {/if}
  {#if mobile && onartifactselect}
    <ArtifactsMenu
      project={worktree.project}
      worktreeId={worktree.id}
      worktreeDir={worktree.dir}
      revision={artifactRevision}
      onselect={onartifactselect}
    />
  {/if}
</div>

<style>
  .topbar-actions-scroll {
    scrollbar-width: none;
  }
  .topbar-actions-scroll::-webkit-scrollbar {
    display: none;
  }
</style>
