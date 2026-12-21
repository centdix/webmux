<script lang="ts">
  import { getArtifactLinkHandler } from "./artifact-link-context";
  import { renderMarkdownBlocksWithLines } from "./markdown";
  import type { LineRange } from "./types";
  import { parseArtifactLink } from "./project-location";

  let {
    source,
    class: extraClass = "",
    testid,
    streaming = false,
  }: {
    source: string;
    class?: string;
    testid?: string;
    /** The text is still streaming in: blocks fade in as they appear. */
    streaming?: boolean;
  } = $props();

  // Through a derived of its own: blocks re-render only when the text itself changes.
  let text = $derived(source);
  let blocks = $derived(renderMarkdownBlocksWithLines(text));

  const formatLines = (lines: LineRange): string => `${lines.start}-${lines.end}`;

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
<div
  class="markdown-prose {extraClass}"
  data-testid={testid}
  data-streaming={streaming || undefined}
  onclick={handleClick}
>
  <!-- Source lines per block, for review comments to name where they point. -->
  {#each blocks as block, index (index)}
    <div
      class="md-block"
      data-lines={formatLines(block.lines)}
      data-item-lines={block.itemLines.map(formatLines).join(",") || undefined}
    >
      {@html block.html}
    </div>
  {/each}
</div>

<style>
  .markdown-prose {
    font-size: 14px;
    line-height: 1.625;
  }
  .md-block + .md-block {
    margin-top: 0.65rem;
  }
  .md-block:not(:first-child):has(> :global(h1), > :global(h2), > :global(h3), > :global(h4)) {
    margin-top: 1.25rem;
  }
  .md-block > :global(:first-child) {
    margin-top: 0;
  }
  .md-block > :global(:last-child) {
    margin-bottom: 0;
  }
  .markdown-prose[data-streaming] > .md-block {
    transition: opacity 600ms ease-out;
  }
  @starting-style {
    .markdown-prose[data-streaming] > .md-block {
      opacity: 0;
    }
  }
  .markdown-prose :global(h1),
  .markdown-prose :global(h2),
  .markdown-prose :global(h3),
  .markdown-prose :global(h4) {
    font-weight: 600;
    line-height: 1.3;
    margin: 0 0 0.5em;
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
  .markdown-prose :global(p),
  .markdown-prose :global(ul),
  .markdown-prose :global(ol),
  .markdown-prose :global(pre),
  .markdown-prose :global(table),
  .markdown-prose :global(blockquote) {
    margin: 0 0 0.65rem;
  }
  .markdown-prose :global(ul) {
    list-style: disc;
    padding-left: 1.5em;
  }
  .markdown-prose :global(ol) {
    list-style: decimal;
    padding-left: 1.5em;
  }
  .markdown-prose :global(li + li) {
    margin-top: 0.2em;
  }
  .markdown-prose :global(li > ul),
  .markdown-prose :global(li > ol) {
    margin: 0.25em 0 0;
  }
  .markdown-prose :global(li > p) {
    margin: 0;
  }
  .markdown-prose :global(a) {
    color: var(--color-accent);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .markdown-prose :global(code) {
    font-family: var(--font-mono);
    font-size: 0.85em;
    background: color-mix(in srgb, currentColor 10%, transparent);
    border-radius: 0.25rem;
    padding: 0.1em 0.35em;
  }
  .markdown-prose :global(pre) {
    background: color-mix(in srgb, var(--color-topbar) 60%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-edge) 70%, transparent);
    border-radius: 0.5rem;
    padding: 0.7em 0.9em;
    overflow-x: auto;
    font-size: 0.92em;
    line-height: 1.55;
  }
  .markdown-prose :global(pre code) {
    background: none;
    padding: 0;
  }
  .markdown-prose :global(blockquote) {
    border-left: 2px solid var(--color-edge);
    padding-left: 0.9em;
    color: var(--color-muted);
  }
  .markdown-prose :global(blockquote > :last-child) {
    margin-bottom: 0;
  }
  .markdown-prose :global(table) {
    border-collapse: collapse;
    display: block;
    overflow-x: auto;
    font-size: 0.95em;
  }
  .markdown-prose :global(th),
  .markdown-prose :global(td) {
    border-bottom: 1px solid color-mix(in srgb, var(--color-edge) 70%, transparent);
    padding: 0.4em 0.75em;
    text-align: left;
  }
  .markdown-prose :global(:is(th, td) > :last-child) {
    margin-bottom: 0;
  }
  .markdown-prose :global(th:first-child),
  .markdown-prose :global(td:first-child) {
    padding-left: 0;
  }
  .markdown-prose :global(th) {
    color: var(--color-muted);
    font-weight: 600;
  }
  .markdown-prose :global(tr:last-child > td) {
    border-bottom: none;
  }
  .markdown-prose :global(hr) {
    border: none;
    border-top: 1px solid var(--color-edge);
    margin: 1.25rem 0;
  }
  .markdown-prose :global(img) {
    max-width: 100%;
  }
</style>
