<script lang="ts">
  import type { WorktreeArtifact } from "./types";
  import {
    commentsAt,
    createAnchor,
    formatMarkdownReviewPrompt,
    groupMarkers,
    locateAnchor,
    type TextSpan,
  } from "./markdown-review";
  import {
    buildDocIndex,
    offsetAtPoint,
    rangeToSpan,
    spanLines,
    spanToRange,
    type DocIndex,
  } from "./markdown-review-dom";
  import { ReviewController } from "./review-controller.svelte";
  import Btn from "./Btn.svelte";
  import MarkdownView from "./MarkdownView.svelte";
  import ReviewPanel from "./ReviewPanel.svelte";

  let {
    project,
    worktreeId,
    artifact,
    source,
  }: { project: string; worktreeId: string; artifact: WorktreeArtifact; source: string } = $props();

  const review: ReviewController = new ReviewController({
    // svelte-ignore state_referenced_locally
    target: { project, worktreeId, documentId: artifact.id },
    locate: (anchor) => index && locateAnchor(index, anchor),
    format: (instruction, entries) =>
      formatMarkdownReviewPrompt(
        artifact.path,
        instruction,
        entries.map(({ comment }) => {
          const span = review.spans.get(comment.id);
          return { anchor: comment.anchor, text: comment.text, lines: index && span ? spanLines(index, span) : null };
        }),
      ),
    oneditorclose: () => {
      document.getSelection()?.removeAllRanges();
      scrollEl?.focus({ preventScroll: true });
    },
  });
  /** Touch screens keep the button out of the way of the native selection handles. */
  const coarsePointer = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  const canHighlight = typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight === "function";
  const MARKER_GAP_PX = 22;

  let scrollEl = $state<HTMLDivElement>();
  let contentEl = $state<HTMLDivElement>();
  let docEl = $state<HTMLDivElement>();
  let index = $state.raw<DocIndex | null>(null);
  let selection = $state.raw<{ span: TextSpan; top: number; left: number } | null>(null);
  let layoutVersion = $state(0);

  // Effects run once the changed blocks are in the DOM: index what is on screen now.
  $effect(() => {
    void source;
    if (!docEl) return;
    index = buildDocIndex(docEl);
    selection = null;
  });

  let ranges = $derived.by(() => {
    const result = new Map<string, Range>();
    for (const [id, span] of review.spans) {
      const range = index && span && spanToRange(index, span);
      if (range) result.set(id, range);
    }
    return result;
  });
  /** Numbered buttons in the right gutter; comments on nearby lines share one. */
  let markers = $derived.by(() => {
    void layoutVersion;
    if (!contentEl) return [];
    const base = contentEl.getBoundingClientRect();
    const measured = review.entries.flatMap(({ comment, number }) => {
      const rect = ranges.get(comment.id)?.getClientRects()[0];
      return rect ? [{ id: comment.id, number, top: rect.top - base.top }] : [];
    });
    return groupMarkers(measured, MARKER_GAP_PX);
  });

  $effect(() => {
    if (!canHighlight) return;
    CSS.highlights.set("md-review", new Highlight(...ranges.values()));
    const active = index && review.activeSpan && spanToRange(index, review.activeSpan);
    if (active) CSS.highlights.set("md-review-active", new Highlight(active));
    return () => {
      CSS.highlights.delete("md-review");
      CSS.highlights.delete("md-review-active");
    };
  });

  $effect(() => {
    if (!contentEl || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => layoutVersion++);
    observer.observe(contentEl);
    return () => observer.disconnect();
  });

  $effect(() => {
    document.addEventListener("selectionchange", captureSelection);
    return () => document.removeEventListener("selectionchange", captureSelection);
  });

  function captureSelection(): void {
    const current = document.getSelection();
    if (!current || current.rangeCount === 0 || current.isCollapsed || !index || !docEl || !contentEl) {
      selection = null;
      return;
    }
    const range = current.getRangeAt(0);
    const span = rangeToSpan(index, docEl, range);
    if (!span) {
      selection = null;
      return;
    }
    const rect = range.getBoundingClientRect();
    const base = contentEl.getBoundingClientRect();
    selection = { span, top: rect.bottom - base.top + 4, left: Math.max(0, rect.left - base.left) };
  }

  function startComment(): void {
    if (!selection || !index) return;
    const anchor = createAnchor(index, selection.span);
    if (review.reattachingId) {
      review.session.reattach(review.reattachingId, anchor);
      review.reattachingId = null;
      document.getSelection()?.removeAllRanges();
      return;
    }
    review.startComment(anchor);
  }

  function showPassage(id: string): void {
    ranges.get(id)?.startContainer.parentElement?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  // Clicking a highlighted passage edits its comment; links, selections and double clicks behave
  // as usual.
  function handleDocClick(event: MouseEvent): void {
    const current = document.getSelection();
    if (!index || !docEl || event.detail > 1 || !(event.target instanceof Element) || event.target.closest("a")) return;
    if (!current?.isCollapsed || !current.anchorNode || !docEl.contains(current.anchorNode)) return;
    review.openComments(
      commentsAt(review.entries, review.spans, offsetAtPoint(index, current.anchorNode, current.anchorOffset)),
    );
  }

  function keepSelection(event: PointerEvent): void {
    event.preventDefault();
  }
</script>

{#snippet commentButton(extraClass: string)}
  <Btn small variant="accent-outline" class={extraClass} onpointerdown={keepSelection} onclick={startComment}
    >{review.reattachingId ? "Reattach here" : "Add comment"}</Btn
  >
{/snippet}

<div class="flex flex-col h-full min-h-0">
  <div bind:this={scrollEl} class="flex-1 min-h-0 overflow-auto outline-none" tabindex="-1">
    <div bind:this={contentEl} class="relative">
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div bind:this={docEl} onclick={handleDocClick}>
        <MarkdownView {source} class="px-6 py-4" testid="artifact-markdown" />
      </div>
      {#each markers as marker (marker.ids.join())}
        <button
          type="button"
          class="absolute right-0.5 inline-flex h-5 min-w-5 cursor-pointer items-center justify-center rounded-full bg-accent px-1 text-[11px] font-semibold text-white hover:opacity-90"
          style:top="{marker.top}px"
          aria-label={marker.ids.length === 1
            ? `Edit comment ${marker.numbers[0]}`
            : `Comments ${marker.numbers.join(", ")}`}
          onclick={() => review.openComments(marker.ids)}>{marker.numbers.join("·")}</button
        >
      {/each}
      {#if selection && !review.editing && !coarsePointer}
        <div class="absolute z-10" style:top="{selection.top}px" style:left="{selection.left}px">
          {@render commentButton("shadow-md")}
        </div>
      {/if}
    </div>
  </div>

  <ReviewPanel
    {review}
    emptyHint="Select text to leave a comment for the agent."
    reattachHint={(number) => `Select the new passage for comment ${number}, then click Reattach here.`}
    onselect={showPassage}
  >
    {#snippet actions()}
      {#if coarsePointer && selection && !review.editing}
        {@render commentButton("")}
      {/if}
    {/snippet}
  </ReviewPanel>
</div>
