<script lang="ts">
  import { html as diff2html, parse } from "diff2html";
  import { ColorSchemeType } from "diff2html/lib/types";
  import "diff2html/bundles/css/diff2html.min.css";
  import {
    anchorRows,
    readDiffRows,
    diffLocation,
    formatDiffReviewPrompt,
    locateRows,
    type DiffRow,
  } from "./diff-review";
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
  /** The row a shift-click extends from. */
  let firstRow = 0;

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

  let files = $derived(parse(diff));
  let rendered = $derived(
    diff2html(files, { outputFormat: "line-by-line", colorScheme: ColorSchemeType.DARK, drawFileList: false }),
  );

  // Effects run once the rendered diff is in the DOM.
  $effect(() => {
    void rendered;
    if (!diffEl) return;
    rows = readDiffRows(
      diffEl,
      files.map((file) => (file.isDeleted ? file.oldName : file.newName)),
    );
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

  // The editor takes room from the diff: keep the lines it is about in view.
  $effect(() => {
    const active = review.activeSpan ? rows.slice(review.activeSpan.start, review.activeSpan.end) : [];
    for (const row of active) row.el.classList.add("diff-active");
    active.at(-1)?.el.scrollIntoView({ block: "nearest" });
    return () => {
      for (const row of active) row.el.classList.remove("diff-active");
    };
  });

  $effect(() => {
    if (!contentEl || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => layoutVersion++);
    observer.observe(contentEl);
    return () => observer.disconnect();
  });

  function rowAt(target: EventTarget | null): number {
    const cell = target instanceof Element ? target.closest("td.d2h-code-linenumber") : null;
    return cell ? rows.findIndex((row) => row.el === cell.parentElement) : -1;
  }

  // A line number starts a comment on its line; while that comment is open, another one moves it
  // there, or extends it with Shift.
  function handleClick(event: MouseEvent): void {
    const row = rowAt(event.target);
    if (row === -1) return;
    const { editing, reattachingId } = review;
    if (editing) {
      if (editing.id && !editing.reattach) return;
      if (!event.shiftKey || rows[firstRow].hunk !== rows[row].hunk) firstRow = row;
      review.editing = { ...editing, anchor: anchorRows(rows, firstRow, row) };
      return;
    }
    firstRow = row;
    const anchor = anchorRows(rows, row, row);
    if (reattachingId) review.startReattach(reattachingId, anchor);
    else review.startComment(anchor);
  }

  /** Keeps the editor focused and the page unselected when clicking line numbers. */
  function handleMouseDown(event: MouseEvent): void {
    if (rowAt(event.target) !== -1) event.preventDefault();
  }

  function showLines(id: string): void {
    const span = review.spans.get(id);
    if (span) rows[span.start].el.scrollIntoView({ block: "center", behavior: "smooth" });
  }
</script>

<div class="diff-review flex flex-col max-h-[60vh] md:max-h-[70vh] rounded-md border border-edge">
  <div bind:this={scrollEl} class="diff-container flex-1 min-h-24 overflow-auto outline-none" tabindex="-1">
    {#if truncated}
      <div class="text-[11px] text-warning px-3 py-1">Truncated (exceeded 1MB)</div>
    {/if}
    {#if !diff}
      <div class="text-sm text-muted py-8 text-center">No changes left</div>
    {/if}
    <div bind:this={contentEl} class="relative">
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div bind:this={diffEl} onclick={handleClick} onmousedown={handleMouseDown}>
        {@html rendered}
      </div>
      <ReviewMarkers {markers} onopen={(ids) => review.openComments(ids)} />
    </div>
  </div>
  <ReviewPanel
    {review}
    emptyHint="Click a line number to leave a comment for the agent, Shift-click another to extend it."
    reattachHint={(number) => `Click the new line number for comment ${number}.`}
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
    position: static;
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
      padding: 0 4px;
    }
  }
  @media (max-width: 768px) {
    .diff-review {
      max-height: calc(100dvh - 12rem);
    }
  }
</style>
