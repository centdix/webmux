<script lang="ts">
  import { untrack } from "svelte";
  import type { ArtifactViewerProps, WorktreeArtifact } from "./types";
  import { fetchWorktreeArtifactContent, fetchWorktreeArtifacts } from "./api";
  import { errorMessage, makeIdeFileUrl } from "./utils";
  import Btn from "./Btn.svelte";
  import IdeButton from "./IdeButton.svelte";
  import MarkdownReview from "./MarkdownReview.svelte";
  import { createCopyFeedback } from "./copyFeedback.svelte";

  const POLL_INTERVAL_MS = 2_000;

  let { project, worktreeId, artifact, sshHost, ide, onclose }: ArtifactViewerProps = $props();

  // svelte-ignore state_referenced_locally
  let current = $state<WorktreeArtifact>(artifact);
  let content = $state<string | Blob | null>(null);
  let imageUrl = $state<string | null>(null);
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

  $effect(() => {
    if (content === null || typeof content === "string") {
      imageUrl = null;
      return;
    }
    const url = URL.createObjectURL(content);
    imageUrl = url;
    return () => URL.revokeObjectURL(url);
  });

  let ideUrl = $derived(makeIdeFileUrl(current.path, sshHost, ide));
</script>

<div class="flex flex-col h-full min-h-0 gap-3">
  <div class="flex items-start justify-between gap-3">
    <div class="min-w-0">
      <h2 class="text-base truncate" title={current.title}>{current.title}</h2>
      <div class="text-[11px] text-muted font-mono truncate" title={current.path}>{current.path}</div>
    </div>
    <Btn small class="shrink-0" onclick={onclose}>Close</Btn>
  </div>
  <div class="flex flex-wrap items-center gap-2">
    {#if ideUrl}
      <IdeButton url={ideUrl} button />
    {/if}
    <Btn small class="min-w-24" onclick={() => feedback.copy("path", current.path)} title="Copy path"
      >{feedback.isCopied("path") ? "Copied" : "Copy path"}</Btn
    >
    {#if current.kind !== "image"}
      <Btn
        small
        class="min-w-28"
        disabled={typeof content !== "string"}
        onclick={() => {
          if (typeof content === "string") feedback.copy("content", content);
        }}
        title="Copy content">{feedback.isCopied("content") ? "Copied" : "Copy content"}</Btn
      >
    {/if}
  </div>

  <div class="flex-1 min-h-0 overflow-hidden rounded-md border border-edge">
    {#if loading}
      <div class="text-sm text-muted py-8 text-center">Loading…</div>
    {:else if error}
      <div class="text-sm text-danger py-8 px-4 text-center">{error}</div>
    {:else if imageUrl}
      <img
        src={imageUrl}
        alt={current.title}
        class="block w-full h-full object-contain"
        onerror={() => (error = "Could not display this image.")}
      />
    {:else if typeof content === "string"}
      {#if current.kind === "markdown"}
        <MarkdownReview {project} {worktreeId} artifact={current} source={content} />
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
</div>

<style>
  .artifact-text {
    white-space: pre-wrap;
    word-break: break-word;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
  }
</style>
