<script lang="ts">
  import { untrack } from "svelte";
  import type { ArtifactViewerDialogProps, WorktreeArtifact } from "./types";
  import { deleteWorktreeArtifact, fetchWorktreeArtifactContent, fetchWorktreeArtifacts } from "./api";
  import { renderMarkdown } from "./markdown";
  import { errorMessage, makeIdeUrl } from "./utils";
  import BaseDialog from "./BaseDialog.svelte";
  import Btn from "./Btn.svelte";
  import IdeButton from "./IdeButton.svelte";

  const POLL_INTERVAL_MS = 2_000;

  let {
    project,
    worktreeId,
    artifact,
    sshHost,
    ide,
    onremove,
    onclose,
  }: ArtifactViewerDialogProps = $props();

  // svelte-ignore state_referenced_locally
  let current = $state<WorktreeArtifact>(artifact);
  let content = $state<string | null>(null);
  let loadedMtime = $state<number | null>(null);
  let loading = $state(true);
  let error = $state("");
  let removing = $state(false);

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

  async function remove(): Promise<void> {
    removing = true;
    try {
      await deleteWorktreeArtifact(project, worktreeId, current.id);
      onremove(current.id);
      onclose();
    } catch (err: unknown) {
      error = errorMessage(err);
      removing = false;
    }
  }

  let ideUrl = $derived(makeIdeUrl(current.path, sshHost, ide));
  let renderedMarkdown = $derived(current.kind === "markdown" && content !== null ? renderMarkdown(content) : "");
</script>

<BaseDialog {onclose} maxWidth="min(1100px, 95vw)" className="artifact-dialog">
  <div class="mb-3 flex items-start justify-between gap-3">
    <div class="min-w-0">
      <h2 class="text-base truncate" title={current.title}>{current.title}</h2>
      <div class="text-[11px] text-muted font-mono truncate" title={current.path}>{current.path}</div>
    </div>
    <div class="shrink-0 flex items-center gap-2">
      {#if ideUrl}
        <IdeButton url={ideUrl} />
      {/if}
      <Btn small onclick={() => void navigator.clipboard.writeText(current.path)} title="Copy path">Copy path</Btn>
      <Btn small onclick={() => void loadContent()} title="Reload">Reload</Btn>
    </div>
  </div>

  <div class="artifact-body rounded-md border border-edge">
    {#if loading}
      <div class="text-sm text-muted py-8 text-center">Loading…</div>
    {:else if error}
      <div class="text-sm text-danger py-8 px-4 text-center">{error}</div>
    {:else if content !== null}
      {#if current.kind === "markdown"}
        <div class="artifact-prose overflow-auto h-full px-6 py-4" data-testid="artifact-markdown">
          {@html renderedMarkdown}
        </div>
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

  <div class="flex justify-between mt-4">
    <Btn
      variant="danger-outline"
      disabled={removing}
      onclick={() => void remove()}
      title="Remove from the artifact list (the file is kept)"
    >Remove</Btn>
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

  .artifact-prose {
    font-size: 14px;
    line-height: 1.6;
    color: var(--color-primary);
  }
  .artifact-prose :global(h1),
  .artifact-prose :global(h2),
  .artifact-prose :global(h3),
  .artifact-prose :global(h4) {
    font-weight: 600;
    line-height: 1.3;
    margin: 1.4em 0 0.6em;
  }
  .artifact-prose :global(h1) { font-size: 1.6em; }
  .artifact-prose :global(h2) { font-size: 1.3em; border-bottom: 1px solid var(--color-edge); padding-bottom: 0.25em; }
  .artifact-prose :global(h3) { font-size: 1.1em; }
  .artifact-prose :global(:first-child) { margin-top: 0; }
  .artifact-prose :global(p),
  .artifact-prose :global(ul),
  .artifact-prose :global(ol),
  .artifact-prose :global(pre),
  .artifact-prose :global(table),
  .artifact-prose :global(blockquote) {
    margin: 0 0 1em;
  }
  .artifact-prose :global(ul) { list-style: disc; padding-left: 1.5em; }
  .artifact-prose :global(ol) { list-style: decimal; padding-left: 1.5em; }
  .artifact-prose :global(li > ul),
  .artifact-prose :global(li > ol) { margin: 0.25em 0 0; }
  .artifact-prose :global(a) { color: var(--color-accent); text-decoration: underline; }
  .artifact-prose :global(code) {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.88em;
    background: var(--color-surface);
    border: 1px solid var(--color-edge);
    border-radius: 4px;
    padding: 0.1em 0.35em;
  }
  .artifact-prose :global(pre) {
    background: var(--color-surface);
    border: 1px solid var(--color-edge);
    border-radius: 6px;
    padding: 0.75em 1em;
    overflow-x: auto;
  }
  .artifact-prose :global(pre code) { background: none; border: none; padding: 0; }
  .artifact-prose :global(blockquote) {
    border-left: 3px solid var(--color-edge);
    padding-left: 1em;
    color: var(--color-muted);
  }
  .artifact-prose :global(table) { border-collapse: collapse; display: block; overflow-x: auto; }
  .artifact-prose :global(th),
  .artifact-prose :global(td) { border: 1px solid var(--color-edge); padding: 0.35em 0.75em; }
  .artifact-prose :global(th) { background: var(--color-surface); font-weight: 600; }
  .artifact-prose :global(hr) { border: none; border-top: 1px solid var(--color-edge); margin: 1.5em 0; }
  .artifact-prose :global(img) { max-width: 100%; }
</style>
