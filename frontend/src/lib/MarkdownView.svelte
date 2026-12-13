<script lang="ts">
  import { getArtifactLinkHandler } from "./artifact-link-context";
  import { renderMarkdown } from "./markdown";
  import { parseArtifactLink } from "./project-location";

  let {
    source,
    class: extraClass = "",
    testid,
  }: {
    source: string;
    class?: string;
    testid?: string;
  } = $props();

  let html = $derived(renderMarkdown(source));

  const onartifactlink = getArtifactLinkHandler();

  // Artifact links open the in-page viewer; modified clicks still open a new tab.
  function handleClick(event: MouseEvent): void {
    if (!onartifactlink || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    if (!(event.target instanceof Element)) return;
    const anchor = event.target.closest("a");
    if (!anchor) return;
    const link = parseArtifactLink(anchor.href, window.location.origin);
    if (!link) return;
    event.preventDefault();
    onartifactlink(link);
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="markdown-prose {extraClass}" data-testid={testid} onclick={handleClick}>
  {@html html}
</div>

<style>
  .markdown-prose {
    font-size: 14px;
    line-height: 1.6;
    color: var(--color-primary);
  }
  .markdown-prose :global(h1),
  .markdown-prose :global(h2),
  .markdown-prose :global(h3),
  .markdown-prose :global(h4) {
    font-weight: 600;
    line-height: 1.3;
    margin: 1.4em 0 0.6em;
  }
  .markdown-prose :global(h1) {
    font-size: 1.6em;
  }
  .markdown-prose :global(h2) {
    font-size: 1.3em;
    border-bottom: 1px solid var(--color-edge);
    padding-bottom: 0.25em;
  }
  .markdown-prose :global(h3) {
    font-size: 1.1em;
  }
  .markdown-prose :global(:first-child) {
    margin-top: 0;
  }
  .markdown-prose :global(p),
  .markdown-prose :global(ul),
  .markdown-prose :global(ol),
  .markdown-prose :global(pre),
  .markdown-prose :global(table),
  .markdown-prose :global(blockquote) {
    margin: 0 0 1em;
  }
  .markdown-prose :global(ul) {
    list-style: disc;
    padding-left: 1.5em;
  }
  .markdown-prose :global(ol) {
    list-style: decimal;
    padding-left: 1.5em;
  }
  .markdown-prose :global(li > ul),
  .markdown-prose :global(li > ol) {
    margin: 0.25em 0 0;
  }
  .markdown-prose :global(a) {
    color: var(--color-accent);
    text-decoration: underline;
  }
  .markdown-prose :global(code) {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.88em;
    background: var(--color-surface);
    border: 1px solid var(--color-edge);
    border-radius: 4px;
    padding: 0.1em 0.35em;
  }
  .markdown-prose :global(pre) {
    background: var(--color-surface);
    border: 1px solid var(--color-edge);
    border-radius: 6px;
    padding: 0.75em 1em;
    overflow-x: auto;
  }
  .markdown-prose :global(pre code) {
    background: none;
    border: none;
    padding: 0;
  }
  .markdown-prose :global(blockquote) {
    border-left: 3px solid var(--color-edge);
    padding-left: 1em;
    color: var(--color-muted);
  }
  .markdown-prose :global(table) {
    border-collapse: collapse;
    display: block;
    overflow-x: auto;
  }
  .markdown-prose :global(th),
  .markdown-prose :global(td) {
    border: 1px solid var(--color-edge);
    padding: 0.35em 0.75em;
  }
  .markdown-prose :global(th) {
    background: var(--color-surface);
    font-weight: 600;
  }
  .markdown-prose :global(hr) {
    border: none;
    border-top: 1px solid var(--color-edge);
    margin: 1.5em 0;
  }
  .markdown-prose :global(img) {
    max-width: 100%;
  }
</style>
