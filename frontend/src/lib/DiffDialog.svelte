<script lang="ts">
  import type { DiffDialogProps, UnpushedCommit } from "./types";
  import { projectApi } from "./api";
  import { DIFF_REVIEW_ID, loadMarkdownReview } from "./markdown-review-storage";
  import { errorMessage } from "./utils";
  import BaseDialog from "./BaseDialog.svelte";
  import Btn from "./Btn.svelte";
  import DiffReview from "./DiffReview.svelte";
  import IdeButton from "./IdeButton.svelte";

  let { project, worktreeId, branch, ideUrl = null, onclose }: DiffDialogProps = $props();

  let uncommitted = $state("");
  let uncommittedTruncated = $state(false);
  let gitStatus = $state("");
  let unpushedCommits = $state<UnpushedCommit[]>([]);
  let loading = $state(true);
  let error = $state("");

  // The parent's prop getters can track the whole worktree object, which every
  // poll replaces: key the fetch on memoized values so it only reruns on change.
  let fetchProject = $derived(project);
  let fetchWorktreeId = $derived(worktreeId);

  $effect(() => {
    loading = true;
    error = "";
    projectApi(fetchProject)
      .fetchWorktreeDiff({ params: { id: fetchWorktreeId } })
      .then((res) => {
        uncommitted = res.uncommitted;
        uncommittedTruncated = res.uncommittedTruncated;
        gitStatus = res.gitStatus;
        unpushedCommits = res.unpushedCommits;
      })
      .catch((err: unknown) => {
        error = errorMessage(err);
      })
      .finally(() => {
        loading = false;
      });
  });

  // Comments outlive their diff, e.g. once the agent commits: they must stay reachable.
  let hasDraftReview = $derived(
    loadMarkdownReview({ project: fetchProject, worktreeId: fetchWorktreeId, documentId: DIFF_REVIEW_ID }).comments
      .length > 0,
  );
  let showsDiff = $derived(!!uncommitted || hasDraftReview);
  let gitStatusLineCount = $derived(gitStatus ? gitStatus.split("\n").filter((line) => line.length > 0).length : 0);
  let hasContent = $derived(showsDiff || gitStatusLineCount > 0 || unpushedCommits.length > 0);

  type DiffTab = "diff" | "status" | "unpushed";
  let activeTab = $state<DiffTab>("diff");

  let initialTabSet = false;
  $effect(() => {
    if (!loading && !error && !initialTabSet) {
      initialTabSet = true;
      activeTab = showsDiff ? "diff" : gitStatusLineCount > 0 ? "status" : "unpushed";
    }
  });
</script>

<BaseDialog {onclose} wide maxWidth="90vw" className="diff-dialog">
  <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
    <h2 class="text-base">Changes &mdash; <span class="font-mono text-sm">{branch}</span></h2>
    {#if ideUrl}
      <IdeButton url={ideUrl} />
    {/if}
  </div>

  {#if loading}
    <div class="text-sm text-muted py-8 text-center">Loading diff...</div>
  {:else if error}
    <div class="text-sm text-danger py-8 text-center">{error}</div>
  {:else if !hasContent}
    <div class="text-sm text-muted py-8 text-center">No changes</div>
  {:else}
    <div class="flex gap-1 mb-3">
      <button
        type="button"
        class="tab-btn"
        class:active={activeTab === "diff"}
        disabled={!showsDiff}
        onclick={() => (activeTab = "diff")}>Current diff</button
      >
      <button
        type="button"
        class="tab-btn"
        class:active={activeTab === "status"}
        disabled={gitStatusLineCount === 0}
        onclick={() => (activeTab = "status")}>Git status ({gitStatusLineCount})</button
      >
      <button
        type="button"
        class="tab-btn"
        class:active={activeTab === "unpushed"}
        disabled={unpushedCommits.length === 0}
        onclick={() => (activeTab = "unpushed")}>Unpushed commits ({unpushedCommits.length})</button
      >
    </div>

    {#if showsDiff}
      <!-- Hidden rather than removed: an open editor holds unsaved text. -->
      <div class:hidden={activeTab !== "diff"}>
        <DiffReview {project} {worktreeId} diff={uncommitted} truncated={uncommittedTruncated} />
      </div>
    {/if}
    {#if activeTab === "status" && gitStatusLineCount > 0}
      <div class="overflow-auto max-h-[60vh] md:max-h-[70vh] rounded-md border border-edge">
        <div class="px-3 py-2 text-[11px] text-muted border-b border-edge bg-surface font-mono">git status --short</div>
        <pre class="git-status-output">{gitStatus}</pre>
      </div>
    {:else if activeTab === "unpushed" && unpushedCommits.length > 0}
      <ul
        class="commit-list overflow-auto max-h-[60vh] md:max-h-[70vh] rounded-md border border-edge list-none m-0 p-0"
      >
        {#each unpushedCommits as commit (commit.hash)}
          <li class="flex items-baseline gap-2 px-3 py-1.5 border-b border-edge last:border-b-0">
            <code class="text-[11px] text-accent shrink-0">{commit.hash}</code>
            <span class="text-[12px] text-primary">{commit.message}</span>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}

  <div class="flex justify-end mt-4">
    <Btn type="button" onclick={onclose}>Close</Btn>
  </div>
</BaseDialog>

<style>
  @media (max-width: 768px) {
    :global(.diff-dialog) {
      max-width: 100vw !important;
      width: 100% !important;
      height: 100dvh;
      max-height: 100dvh;
      margin: 0;
      border-radius: 0 !important;
      font-size: 11px;
    }
  }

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
