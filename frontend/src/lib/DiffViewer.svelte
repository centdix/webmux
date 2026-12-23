<script lang="ts">
  import { SvelteSet } from "svelte/reactivity";
  import type { DiffViewerProps, WorktreeDiffResponse } from "./types";
  import { projectApi } from "./api";
  import {
    BRANCH_REVIEW_ID,
    DIFF_REVIEW_ID,
    loadMarkdownReview,
    markdownReviewStorageKey,
    unsavedDrafts,
  } from "./markdown-review-storage";
  import { errorMessage } from "./utils";
  import Btn from "./Btn.svelte";
  import DiffReview from "./DiffReview.svelte";
  import IdeButton from "./IdeButton.svelte";

  const POLL_INTERVAL_MS = 5_000;

  let { project, worktreeId, branch, ideUrl = null, onclose }: DiffViewerProps = $props();

  let changes = $state.raw<WorktreeDiffResponse | null>(null);
  let error = $state("");

  // The parent's prop getters can track the whole worktree object, which every
  // poll replaces: key the fetch on memoized values so it only reruns on change.
  let fetchProject = $derived(project);
  let fetchWorktreeId = $derived(worktreeId);

  $effect(() => {
    const client = projectApi(fetchProject);
    const params = { id: fetchWorktreeId };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    async function load(): Promise<void> {
      try {
        const latest = await client.fetchWorktreeDiff({ params });
        if (stopped) return;
        changes = latest;
        error = "";
      } catch (err: unknown) {
        // A failed refresh keeps what is shown: the next one may work.
        if (!stopped && !changes) error = errorMessage(err);
      }
      if (!stopped) schedule();
    }
    function schedule(): void {
      timer = setTimeout(() => (document.hidden ? schedule() : void load()), POLL_INTERVAL_MS);
    }

    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  });

  type DiffTab = "branch" | "diff" | "status" | "unpushed";
  let activeTab = $state<DiffTab | null>(null);
  /** A diff is rendered once its tab is opened, then only hidden: an open editor holds unsaved text. */
  const openedTabs = new SvelteSet<DiffTab>();

  function isBeingCommented(documentId: string): boolean {
    return unsavedDrafts.has(
      markdownReviewStorageKey({ project: fetchProject, worktreeId: fetchWorktreeId, documentId }),
    );
  }
  // Comments outlive their diff, e.g. once the agent commits: they must stay reachable.
  function hasDraft(documentId: string): boolean {
    const target = { project: fetchProject, worktreeId: fetchWorktreeId, documentId };
    return loadMarkdownReview(target).comments.length > 0 || isBeingCommented(documentId);
  }
  let branchDiff = $derived(changes?.branchDiff ?? null);
  let gitStatus = $derived(changes?.gitStatus ?? "");
  let unpushedCommits = $derived(changes?.unpushedCommits ?? []);
  let hasBranchDraft = $derived(hasDraft(BRANCH_REVIEW_ID));
  let hasDiffDraft = $derived(hasDraft(DIFF_REVIEW_ID));
  let showsBranch = $derived(!!branchDiff?.diff || hasBranchDraft || openedTabs.has("branch"));
  let showsDiff = $derived(!!changes?.uncommitted || hasDiffDraft || openedTabs.has("diff"));
  let gitStatusLineCount = $derived(gitStatus ? gitStatus.split("\n").filter((line) => line.length > 0).length : 0);
  let hasContent = $derived(showsBranch || showsDiff || gitStatusLineCount > 0 || unpushedCommits.length > 0);

  function openTab(tab: DiffTab): void {
    openedTabs.add(tab);
    activeTab = tab;
  }

  function firstTab(): DiffTab {
    if (isBeingCommented(BRANCH_REVIEW_ID)) return "branch";
    if (isBeingCommented(DIFF_REVIEW_ID)) return "diff";
    if (showsBranch) return "branch";
    if (showsDiff) return "diff";
    return gitStatusLineCount > 0 ? "status" : "unpushed";
  }

  $effect(() => {
    if (changes && hasContent && !activeTab) openTab(firstTab());
  });
</script>

<div class="flex flex-col h-full min-h-0 gap-3">
  <div class="flex items-center justify-between gap-3">
    <h2 class="min-w-0 truncate text-base" title={branch}>
      Changes &mdash; <span class="font-mono text-sm">{branch}</span>
    </h2>
    <div class="flex shrink-0 items-center gap-3">
      {#if ideUrl}
        <IdeButton url={ideUrl} />
      {/if}
      <Btn small onclick={onclose}>Close</Btn>
    </div>
  </div>

  {#if error}
    <div class="text-sm text-danger py-8 text-center">{error}</div>
  {:else if !changes}
    <div class="text-sm text-muted py-8 text-center">Loading diff...</div>
  {:else if !hasContent}
    <div class="text-sm text-muted py-8 text-center">No changes</div>
  {:else}
    <div class="flex flex-wrap gap-1">
      <button
        type="button"
        class="tab-btn"
        class:active={activeTab === "branch"}
        disabled={!showsBranch}
        onclick={() => openTab("branch")}>{branchDiff ? `Branch vs ${branchDiff.base}` : "Branch"}</button
      >
      <button
        type="button"
        class="tab-btn"
        class:active={activeTab === "diff"}
        disabled={!showsDiff}
        onclick={() => openTab("diff")}>Current diff</button
      >
      <button
        type="button"
        class="tab-btn"
        class:active={activeTab === "status"}
        disabled={gitStatusLineCount === 0}
        onclick={() => openTab("status")}>Git status ({gitStatusLineCount})</button
      >
      <button
        type="button"
        class="tab-btn"
        class:active={activeTab === "unpushed"}
        disabled={unpushedCommits.length === 0}
        onclick={() => openTab("unpushed")}>Unpushed commits ({unpushedCommits.length})</button
      >
    </div>

    {#if showsBranch && openedTabs.has("branch")}
      <div class="flex-1 min-h-0" class:hidden={activeTab !== "branch"}>
        <DiffReview
          {project}
          {worktreeId}
          documentId={BRANCH_REVIEW_ID}
          subject={branchDiff
            ? `this branch, uncommitted changes included (git diff --merge-base ${branchDiff.base})`
            : "this branch"}
          diff={branchDiff?.diff ?? ""}
          truncated={branchDiff?.truncated ?? false}
        />
      </div>
    {/if}
    {#if showsDiff && openedTabs.has("diff")}
      <div class="flex-1 min-h-0" class:hidden={activeTab !== "diff"}>
        <DiffReview
          {project}
          {worktreeId}
          documentId={DIFF_REVIEW_ID}
          subject="the uncommitted changes (git diff HEAD)"
          diff={changes.uncommitted}
          truncated={changes.uncommittedTruncated}
        />
      </div>
    {/if}
    {#if activeTab === "status"}
      <div class="flex-1 min-h-0 overflow-auto rounded-md border border-edge">
        <div class="px-3 py-2 text-[11px] text-muted border-b border-edge bg-surface font-mono">git status --short</div>
        <pre class="git-status-output">{gitStatus}</pre>
      </div>
    {:else if activeTab === "unpushed"}
      <ul class="flex-1 min-h-0 overflow-auto rounded-md border border-edge list-none m-0 p-0">
        {#each unpushedCommits as commit (commit.hash)}
          <li class="flex items-baseline gap-2 px-3 py-1.5 border-b border-edge last:border-b-0">
            <code class="text-[11px] text-accent shrink-0">{commit.hash}</code>
            <span class="text-[12px] text-primary">{commit.message}</span>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>

<style>
  .tab-btn {
    padding: 4px 12px;
    font-size: 11px;
    border-radius: 4px;
    border: 1px solid var(--color-edge);
    background: transparent;
    color: var(--color-muted);
    cursor: pointer;
  }
  .tab-btn:hover {
    color: var(--color-primary);
    background: var(--color-hover);
  }
  .tab-btn.active {
    background: var(--color-surface);
    color: var(--color-primary);
    border-color: var(--color-accent);
  }
  .tab-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .tab-btn:disabled:hover {
    color: var(--color-muted);
    background: transparent;
  }

  .git-status-output {
    margin: 0;
    padding: 12px;
    font-size: 12px;
    color: var(--color-primary);
    white-space: pre-wrap;
    word-break: break-word;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
  }
</style>
