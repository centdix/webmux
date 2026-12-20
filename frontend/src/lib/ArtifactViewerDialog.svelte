<script lang="ts">
  import { untrack } from "svelte";
  import type { ArtifactViewerDialogProps, WorktreeArtifact } from "./types";
  import { fetchWorktreeArtifactContent, fetchWorktreeArtifacts } from "./api";
  import { errorMessage, makeIdeUrl } from "./utils";
  import BaseDialog from "./BaseDialog.svelte";
  import Btn from "./Btn.svelte";
  import IdeButton from "./IdeButton.svelte";
  import MarkdownView from "./MarkdownView.svelte";
  import { createCopyFeedback } from "./copyFeedback.svelte";

  const POLL_INTERVAL_MS = 2_000;

  let { project, worktreeId, artifact, sshHost, ide, onclose }: ArtifactViewerDialogProps = $props();

  // svelte-ignore state_referenced_locally
  let current = $state<WorktreeArtifact>(artifact);
  let content = $state<string | null>(null);
  let loadedMtime = $state<number | null>(null);
  let loading = $state(true);
  let error = $state("");

  const feedback = createCopyFeedback<"path" | "content">();

  async function loadContent(): Promise<void> {
    try {
      const result = await fetchWorktreeArtifactContent(project, worktreeId, current.id);
      content = result.content;
      loadedMtime = result.mtimeMs;
      error = "";
    } catch (err: unknown) {
      content = null;
      loadedMtime = null;
      error = errorMessage(err);
    } finally {
      loading = false;
    }
  }

  async function poll(): Promise<void> {
    const artifacts = await fetchWorktreeArtifacts(project, worktreeId).catch(() => null);
    const latest = artifacts?.find((candidate) => candidate.id === current.id);
    if (!latest) return;
    current = latest;
    if (latest.mtimeMs !== loadedMtime) await loadContent();
  }

  $effect(() => {
    untrack(() => void loadContent());
    const timer = setInterval(() => void poll(), POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  });

  let ideUrl = $derived(makeIdeUrl(current.path, sshHost, ide));
</script>

<BaseDialog {onclose} maxWidth="90vw" className="artifact-dialog">
  <div class="mb-3 flex items-start justify-between gap-3">
    <div class="min-w-0">
      <h2 class="text-base truncate" title={current.title}>{current.title}</h2>
      <div class="text-[11px] text-muted font-mono truncate" title={current.path}>{current.path}</div>
    </div>
    <div class="shrink-0 flex items-center gap-2">
      {#if ideUrl}
        <IdeButton url={ideUrl} button />
      {/if}
      <Btn small class="min-w-24" onclick={() => feedback.copy("path", current.path)} title="Copy path"
        >{feedback.isCopied("path") ? "Copied" : "Copy path"}</Btn
      >
      <Btn
        small
        class="min-w-28"
        disabled={content === null}
        onclick={() => feedback.copy("content", content ?? "")}
        title="Copy content">{feedback.isCopied("content") ? "Copied" : "Copy content"}</Btn
      >
    </div>
  </div>

  <div class="artifact-body rounded-md border border-edge">
    {#if loading}
      <div class="text-sm text-muted py-8 text-center">Loading…</div>
    {:else if error}
      <div class="text-sm text-danger py-8 px-4 text-center">{error}</div>
    {:else if content !== null}
      {#if current.kind === "markdown"}
        <MarkdownView source={content} class="overflow-auto h-full px-6 py-4" testid="artifact-markdown" />
      {:else if current.kind === "html"}
        <iframe
          title={current.title}
          sandbox="allow-scripts"
          srcdoc={content}
          class="w-full h-full border-0 bg-white rounded-md"
        ></iframe>
      {:else}
        <pre class="artifact-text overflow-auto h-full m-0 p-3 text-xs text-primary">{content}</pre>
      {/if}
    {/if}
  </div>

  <div class="flex justify-end mt-4">
    <Btn onclick={onclose}>Close</Btn>
  </div>
</BaseDialog>

<style>
  .artifact-body {
    height: 70vh;
    overflow: hidden;
  }

  @media (max-width: 768px) {
    :global(.artifact-dialog) {
      max-width: 100vw !important;
      width: 100% !important;
      height: 100dvh;
      max-height: 100dvh;
      margin: 0;
      border-radius: 0 !important;
    }
    .artifact-body {
      height: calc(100dvh - 10rem);
    }
  }

  .artifact-text {
    white-space: pre-wrap;
    word-break: break-word;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
  }
</style>
