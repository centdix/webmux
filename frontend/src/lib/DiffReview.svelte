<script lang="ts">
  import { untrack } from "svelte";
  import { html as diff2html, parse } from "diff2html";
  import { ColorSchemeType } from "diff2html/lib/types";
  import "diff2html/bundles/css/diff2html.min.css";
  import {
    anchorRows,
    readDiffRows,
    diffLocation,
    formatDiffReviewPrompt,
    locateRows,
    selectRows,
    type DiffRow,
  } from "./diff-review";
  import type { MarkdownAnchor } from "./types";
  import { groupMarkers } from "./markdown-review";
  import { ReviewController } from "./review-controller.svelte";
  import ReviewMarkers from "./ReviewMarkers.svelte";
  import ReviewPanel from "./ReviewPanel.svelte";

  let {
    project,
    worktreeId,
    documentId,
    subject,
    diff,
    truncated,
  }: {
    project: string;
    worktreeId: string;
    /** Which of the worktree's diffs this is: each has its own draft. */
    documentId: string;
    /** What the diff shows, as told to the agent. */
    subject: string;
    diff: string;
    truncated: boolean;
  } = $props();

  let scrollEl = $state<HTMLDivElement>();
  let contentEl = $state<HTMLDivElement>();
  let diffEl = $state<HTMLDivElement>();
  let rows = $state.raw<DiffRow[]>([]);
  let layoutVersion = $state(0);
  /** The row a shift-click extends from; -1 when the open comment's lines are gone. */
  let firstRow = -1;
  /** The rows being selected. Kept apart from the open comment until released: opening the editor
   *  moves the lines under the pointer. */
  let drag = $state.raw<{ from: number; to: number } | null>(null);

  const review: ReviewController = new ReviewController({
    // svelte-ignore state_referenced_locally
    target: { project, worktreeId, documentId },
    locate: (anchor) => locateRows(rows, anchor),
    format: (instruction, entries) =>
      formatDiffReviewPrompt(
        rows,
        subject,
        instruction,
        entries.map((entry) => entry.comment),
      ),
    oneditorclose: () => scrollEl?.focus({ preventScroll: true }),
  });

  /** A saved comment stays on its lines, unless it is being reattached. */
  let canSelect = $derived(!review.editing?.id || review.editing.reattach);

  /** The diff on screen: a new one waits for the end of a drag, whose rows it would replace. */
  // svelte-ignore state_referenced_locally
  let shownDiff = $state.raw(diff);
  /** Where to scroll back to once a new diff is rendered. */
  let scrollAnchor: { anchor: MarkdownAnchor; top: number } | null = null;

  $effect.pre(() => {
    if (drag || diff === shownDiff) return;
    scrollAnchor = untrack(readScrollAnchor);
    shownDiff = diff;
  });

  /** The first line in view and its position, unless scrolled to the top. */
  function readScrollAnchor(): { anchor: MarkdownAnchor; top: number } | null {
    if (!scrollEl?.scrollTop || !diffEl) return null;
    const viewTop = scrollEl.getBoundingClientRect().top;
    const isInView = (el: Element): boolean => el.getBoundingClientRect().bottom > viewTop;
    // Measuring a line lays out its whole file: look for the file first.
    const file = [...diffEl.querySelectorAll(".d2h-file-wrapper")].find(isInView);
    const start = rows.findIndex((row) => file?.contains(row.el) && isInView(row.el));
    if (start === -1) return null;
    const { top } = rows[start].el.getBoundingClientRect();
    return { anchor: anchorRows(rows, { start, end: start + 1 }), top };
  }

  let files = $derived(parse(shownDiff));
  let rendered = $derived(
    diff2html(files, {
      outputFormat: "line-by-line",
      colorScheme: ColorSchemeType.DARK,
      drawFileList: false,
      wrapLines: true,
    }),
  );

  // Effects run once the rendered diff is in the DOM.
  $effect(() => {
    void rendered;
    if (!diffEl) return;
    rows = readDiffRows(
      diffEl,
      files.map((file) => (file.isDeleted ? file.oldName : file.newName)),
    );
    untrack(() => {
      firstRow = review.activeSpan?.start ?? -1;
      const span = scrollAnchor && locateRows(rows, scrollAnchor.anchor);
      if (scrollEl && scrollAnchor && span)
        scrollEl.scrollTop += rows[span.start].el.getBoundingClientRect().top - scrollAnchor.top;
      scrollAnchor = null;
    });
  });

  let markers = $derived.by(() => {
    void layoutVersion;
    if (!contentEl) return [];
    const base = contentEl.getBoundingClientRect();
    const measured = review.entries.flatMap(({ comment, number }) => {
      const span = review.spans.get(comment.id);
      if (!span) return [];
      return [{ id: comment.id, number, top: rows[span.start].el.getBoundingClientRect().top - base.top }];
    });
    return groupMarkers(measured);
  });

  $effect(() => {
    const commented = [...review.spans.values()].flatMap((span) => (span ? rows.slice(span.start, span.end) : []));
    for (const row of commented) row.el.classList.add("diff-commented");
    return () => {
      for (const row of commented) row.el.classList.remove("diff-commented");
    };
  });

  $effect(() => {
    const span = drag ? selectRows(rows, drag.from, drag.to) : review.activeSpan;
    const active = span ? rows.slice(span.start, span.end) : [];
    for (const row of active) row.el.classList.add("diff-active");
    return () => {
      for (const row of active) row.el.classList.remove("diff-active");
    };
  });

  // The editor takes room from the diff: keep the lines it is about in view. Not when the diff
  // changes, which would take the reader away from what they scrolled to.
  $effect(() => {
    void review.editing;
    void review.shownId;
    untrack(() => {
      const span = review.activeSpan;
      if (span) rows[span.end - 1].el.scrollIntoView({ block: "nearest" });
    });
  });

  $effect(() => {
    if (!contentEl || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => layoutVersion++);
    observer.observe(contentEl);
    return () => observer.disconnect();
  });

  function rowAt(target: EventTarget | null): number {
    const el = target instanceof Element ? target.closest("tr") : null;
    return el ? rows.findIndex((row) => row.el === el) : -1;
  }

  function isLineNumber(target: EventTarget | null): boolean {
    return target instanceof Element && target.closest("td.d2h-code-linenumber") !== null;
  }

  function handlePointerDown(event: PointerEvent): void {
    if (event.button !== 0 || !canSelect || !isLineNumber(event.target)) return;
    const row = rowAt(event.target);
    if (row === -1) return;
    const extend = event.shiftKey && review.editing && rows[firstRow]?.hunk === rows[row].hunk;
    if (!extend) firstRow = row;
    drag = { from: firstRow, to: row };
  }

  function handlePointerOver(event: PointerEvent): void {
    if (!drag) return;
    const row = rowAt(event.target);
    if (row !== -1) drag = { from: drag.from, to: row };
  }

  // Selected lines start a comment, or become those of the one being written.
  function handlePointerUp(): void {
    if (!drag) return;
    const anchor = anchorRows(rows, selectRows(rows, drag.from, drag.to));
    drag = null;
    const { editing, reattachingId } = review;
    if (editing) review.editing = { ...editing, anchor };
    else if (reattachingId) review.startReattach(reattachingId, anchor);
    else review.startComment(anchor);
  }

  /** Keeps the editor focused and the page unselected when pressing line numbers. */
  function handleMouseDown(event: MouseEvent): void {
    if (isLineNumber(event.target)) event.preventDefault();
  }

  function showLines(id: string): void {
    const span = review.spans.get(id);
    if (span) rows[span.start].el.scrollIntoView({ block: "center", behavior: "smooth" });
  }
</script>

<svelte:window onpointerup={handlePointerUp} onpointercancel={() => (drag = null)} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="flex flex-col h-full min-h-0 overflow-hidden rounded-md border border-edge"
  onkeydown={review.handleKeydown}
>
  <div bind:this={scrollEl} class="diff-container flex-1 min-h-24 overflow-auto outline-none" tabindex="-1">
    {#if truncated}
      <div class="text-[11px] text-warning px-3 py-1">Truncated (exceeded 1MB)</div>
    {/if}
    {#if !shownDiff}
      <div class="text-sm text-muted py-8 text-center">No changes left</div>
    {/if}
    <div bind:this={contentEl} class="relative">
      <!-- svelte-ignore a11y_no_static_element_interactions, a11y_mouse_events_have_key_events -->
      <div
        bind:this={diffEl}
        class:can-select={canSelect}
        onpointerdown={handlePointerDown}
        onpointerover={handlePointerOver}
        onmousedown={handleMouseDown}
      >
        {@html rendered}
      </div>
      <ReviewMarkers {markers} onopen={(ids) => review.openComments(ids)} />
    </div>
  </div>
  <ReviewPanel
    {review}
    emptyHint="Click a line number, or drag across several, to leave a comment for the agent."
    reattachHint={(number) => `Click or drag across the new line numbers for comment ${number}.`}
    locationOf={(anchor) => diffLocation(rows, anchor)}
    onselect={showLines}
  />
</div>

<style>
  .diff-container {
    font-size: 12px;
  }

  /* Laying out every line of a 1MB diff takes seconds: skip the files off screen. */
  .diff-container :global(.d2h-file-wrapper) {
    content-visibility: auto;
    contain-intrinsic-size: auto 500px;
  }
  .diff-container :global(.d2h-wrapper) {
    background: transparent;
  }
  .diff-container :global(.d2h-file-header) {
    background: var(--color-surface);
    border-color: var(--color-edge);
    color: var(--color-primary);
  }
  .diff-container :global(.d2h-file-name) {
    color: var(--color-primary);
  }
  .diff-container :global(.d2h-code-linenumber),
  .diff-container :global(.d2h-code-line) {
    color: var(--color-primary);
    font-size: 11px;
  }
  .diff-container :global(.d2h-code-line-ctn) {
    color: var(--color-primary);
  }
  .diff-container :global(td.d2h-code-linenumber) {
    border-color: var(--color-edge);
    /* Holds the hover "+"; diff2html makes the cells of wrapped lines static. */
    position: relative !important;
  }
  @media (hover: hover) {
    .can-select :global(tr:hover td.d2h-code-linenumber:not(.d2h-info)::after) {
      content: "+";
      position: absolute;
      z-index: 1;
      /* Centered on the first line of a wrapped one, over its sign rather than its code. */
      top: 0.45em;
      right: -20px;
      width: 18px;
      height: 18px;
      transform: translateY(-50%);
      border-radius: 4px;
      background: var(--color-accent);
      color: white;
      font-size: 15px;
      line-height: 17px;
      text-align: center;
    }
  }
  .diff-container :global(td.d2h-code-linenumber:not(.d2h-info):hover) {
    color: var(--color-accent);
  }
  .diff-container :global(tr.diff-commented td) {
    box-shadow: inset 0 0 0 100vmax color-mix(in srgb, var(--color-accent) 12%, transparent);
  }
  .diff-container :global(tr.diff-active td) {
    box-shadow: inset 0 0 0 100vmax color-mix(in srgb, var(--color-accent) 28%, transparent);
  }

  @media (max-width: 768px) {
    .diff-container {
      font-size: 10px;
    }
    .diff-container :global(.d2h-code-line),
    .diff-container :global(.d2h-code-linenumber) {
      font-size: 10px;
    }
  }
</style>
