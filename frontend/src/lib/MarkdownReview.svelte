<script lang="ts">
  import type { MarkdownAnchor, WorktreeArtifact } from "./types";
  import { sendWorktreePrompt } from "./api";
  import { createAnchor, formatMarkdownReviewPrompt, locateAnchor, type TextSpan } from "./markdown-review";
  import { buildDocIndex, offsetAtPoint, rangeToSpan, spanToRange, type DocIndex } from "./markdown-review-dom";
  import { MarkdownReviewSession } from "./markdown-review-session.svelte";
  import { getToastController } from "./toast-context";
  import { errorMessage } from "./utils";
  import Btn from "./Btn.svelte";
  import LinkBtn from "./LinkBtn.svelte";
  import MarkdownView from "./MarkdownView.svelte";
  import MarkdownReviewEditor from "./MarkdownReviewEditor.svelte";
  import MarkdownReviewList from "./MarkdownReviewList.svelte";

  let {
    project,
    worktreeId,
    artifact,
    source,
  }: { project: string; worktreeId: string; artifact: WorktreeArtifact; source: string } = $props();

  // svelte-ignore state_referenced_locally
  const session = new MarkdownReviewSession({ project, worktreeId, artifactId: artifact.id });
  const toast = getToastController();
  /** Touch screens keep the button out of the way of the native selection handles. */
  const coarsePointer = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  const canHighlight = typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight === "function";
  const MARKER_GAP_PX = 22;

  let scrollEl = $state<HTMLDivElement>();
  let contentEl = $state<HTMLDivElement>();
  let docEl = $state<HTMLDivElement>();
  let index = $state.raw<DocIndex | null>(null);
  let selection = $state.raw<{ span: TextSpan; top: number; left: number } | null>(null);
  let editing = $state.raw<{ id: string | null; anchor: MarkdownAnchor; span: TextSpan | null; text: string } | null>(
    null,
  );
  let shownId = $state<string | null>(null);
  let reattachingId = $state<string | null>(null);
  let listOpen = $state(false);
  let sending = $state(false);
  let sendError = $state("");
  let layoutVersion = $state(0);

  // Effects run once the changed blocks are in the DOM: index what is on screen now.
  $effect(() => {
    void source;
    if (!docEl) return;
    index = buildDocIndex(docEl);
    selection = null;
  });

  let spans = $derived(
    new Map(session.review.comments.map((comment) => [comment.id, index && locateAnchor(index, comment.anchor)])),
  );
  let entries = $derived.by(() => {
    const placed = session.review.comments
      .filter((comment) => spans.get(comment.id))
      .sort((a, b) => (spans.get(a.id)?.start ?? 0) - (spans.get(b.id)?.start ?? 0));
    const changed = session.review.comments.filter((comment) => !spans.get(comment.id));
    return [...placed, ...changed].map((comment, i) => ({ comment, number: i + 1, changed: !spans.get(comment.id) }));
  });
  let ranges = $derived.by(() => {
    const result = new Map<string, Range>();
    for (const [id, span] of spans) {
      const range = index && span && spanToRange(index, span);
      if (range) result.set(id, range);
    }
    return result;
  });
  let activeSpan = $derived(editing ? editing.span : shownId ? (spans.get(shownId) ?? null) : null);
  let unresolved = $derived(entries.filter((entry) => entry.changed && !entry.comment.sendOriginal).length);
  let count = $derived(entries.length);
  let reattachingNumber = $derived(entries.find((entry) => entry.comment.id === reattachingId)?.number);
  let canSend = $derived(count > 0 && !editing && !sending && unresolved === 0);

  /** Numbered buttons in the right gutter; comments on nearby lines share one. */
  let markers = $derived.by(() => {
    void layoutVersion;
    if (!contentEl) return [];
    const base = contentEl.getBoundingClientRect();
    const placed: Array<{ ids: string[]; numbers: number[]; top: number }> = [];
    const measured = entries
      .flatMap(({ comment, number }) => {
        const range = ranges.get(comment.id);
        const rect = range && typeof range.getClientRects === "function" ? range.getClientRects()[0] : undefined;
        return rect ? [{ id: comment.id, number, top: rect.top - base.top }] : [];
      })
      .sort((a, b) => a.top - b.top);
    for (const marker of measured) {
      const last = placed.at(-1);
      if (last && marker.top - last.top < MARKER_GAP_PX) {
        last.ids.push(marker.id);
        last.numbers.push(marker.number);
      } else placed.push({ ids: [marker.id], numbers: [marker.number], top: marker.top });
    }
    return placed;
  });

  $effect(() => {
    if (!canHighlight) return;
    CSS.highlights.set("md-review", new Highlight(...ranges.values()));
    const active = index && activeSpan && spanToRange(index, activeSpan);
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
    const rect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
    const base = contentEl.getBoundingClientRect();
    selection = {
      span,
      top: rect ? rect.bottom - base.top + 4 : 0,
      left: rect ? Math.max(0, rect.left - base.left) : 0,
    };
  }

  function startComment(): void {
    if (!selection || !index) return;
    const anchor = createAnchor(index, selection.span);
    if (reattachingId) {
      session.reattach(reattachingId, anchor);
      reattachingId = null;
      document.getSelection()?.removeAllRanges();
      return;
    }
    editing = { id: null, anchor, span: selection.span, text: "" };
  }

  function editComment(id: string): void {
    const comment = session.review.comments.find((candidate) => candidate.id === id);
    if (comment) editing = { id, anchor: comment.anchor, span: spans.get(id) ?? null, text: comment.text };
  }

  function closeEditor(): void {
    editing = null;
    document.getSelection()?.removeAllRanges();
    scrollEl?.focus({ preventScroll: true });
  }

  function saveComment(text: string): void {
    if (!editing) return;
    if (editing.id) session.update(editing.id, { text });
    else session.add(editing.anchor, text);
    closeEditor();
  }

  function deleteComment(id: string): void {
    session.remove(id);
    if (editing?.id === id) closeEditor();
    if (reattachingId === id) reattachingId = null;
    if (session.review.comments.length === 0) listOpen = false;
  }

  function showPassage(id: string): void {
    shownId = id;
    ranges.get(id)?.startContainer.parentElement?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  function openFromPoint(ids: string[]): void {
    if (ids.length === 1) editComment(ids[0]);
    else if (ids.length > 1) listOpen = true;
  }

  // Clicking a highlighted passage edits its comment; links and selections behave as usual.
  function handleDocClick(event: MouseEvent): void {
    const current = document.getSelection();
    if (!index || !docEl || !(event.target instanceof Element) || event.target.closest("a")) return;
    if (!current?.isCollapsed || !current.anchorNode || !docEl.contains(current.anchorNode)) return;
    const offset = offsetAtPoint(index, current.anchorNode, current.anchorOffset);
    openFromPoint(
      entries
        .filter(({ comment }) => {
          const span = spans.get(comment.id);
          return span && span.start <= offset && offset <= span.end;
        })
        .map(({ comment }) => comment.id),
    );
  }

  async function send(): Promise<void> {
    if (!canSend) return;
    const submitted = $state.snapshot(session.review);
    const text = formatMarkdownReviewPrompt(
      artifact.path,
      submitted.instruction,
      entries.map(({ comment, changed }) => ({ anchor: comment.anchor, text: comment.text, outdated: changed })),
    );
    sending = true;
    sendError = "";
    try {
      const result = await sendWorktreePrompt(project, worktreeId, { text, mode: "queue" });
      session.clearSubmitted(submitted);
      listOpen = false;
      toast.success(result.delivery === "queued" ? "Queued for the agent" : "Sent to the agent");
    } catch (err: unknown) {
      sendError = errorMessage(err);
    } finally {
      sending = false;
    }
  }

  function keepSelection(event: PointerEvent): void {
    event.preventDefault();
  }
</script>

{#snippet commentButton(extraClass: string)}
  <Btn small variant="accent-outline" class={extraClass} onpointerdown={keepSelection} onclick={startComment}
    >{reattachingId ? "Reattach here" : "+ Comment"}</Btn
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
          onclick={() => openFromPoint(marker.ids)}>{marker.numbers.join("·")}</button
        >
      {/each}
      {#if selection && !editing && !coarsePointer}
        <div class="absolute z-10" style:top="{selection.top}px" style:left="{selection.left}px">
          {@render commentButton("shadow-md")}
        </div>
      {/if}
    </div>
  </div>

  {#if editing}
    {#key editing}
      <MarkdownReviewEditor
        quote={editing.anchor.quote}
        initialText={editing.text}
        isNew={editing.id === null}
        onsave={saveComment}
        oncancel={closeEditor}
        ondelete={editing.id ? () => editing?.id && deleteComment(editing.id) : undefined}
      />
    {/key}
  {/if}

  <div class="flex flex-col gap-2 border-t border-edge p-2">
    {#if listOpen && count > 0}
      <MarkdownReviewList
        {entries}
        onselect={showPassage}
        onedit={editComment}
        ondelete={deleteComment}
        onreattach={(id) => {
          reattachingId = id;
          listOpen = false;
        }}
        onsendoriginal={(id, sendOriginal) => session.update(id, { sendOriginal })}
      />
    {/if}
    {#if !session.persisted}
      <p class="m-0 text-[11px] text-warning">This browser won't save the review: it is lost when you close it.</p>
    {/if}
    {#if reattachingNumber}
      <p class="m-0 text-[11px] text-muted">
        Select the new passage for comment {reattachingNumber}, then click Reattach here.
        <LinkBtn onclick={() => (reattachingId = null)}>Cancel</LinkBtn>
      </p>
    {:else if unresolved > 0}
      <p class="m-0 text-[11px] text-warning">
        {unresolved} passage{unresolved === 1 ? "" : "s"} changed: reattach, delete or send the original quote.
      </p>
    {/if}
    {#if sendError}
      <p class="m-0 text-[11px] text-danger">{sendError}</p>
    {/if}
    <div class="flex flex-wrap items-center gap-2">
      {#if coarsePointer && selection && !editing}
        {@render commentButton("")}
      {/if}
      {#if count === 0}
        <span class="text-[11px] text-muted">Select text to leave a comment for the agent.</span>
      {:else}
        <Btn small aria-expanded={listOpen} onclick={() => (listOpen = !listOpen)}
          >{count} comment{count === 1 ? "" : "s"}</Btn
        >
        <input
          type="text"
          class="flex-1 min-w-40 px-2.5 py-1 rounded-md border border-edge bg-surface text-primary text-[12px] placeholder:text-muted/50 outline-none focus:border-accent"
          placeholder="Overall instruction (optional)"
          aria-label="Overall instruction"
          value={session.review.instruction}
          oninput={(event: Event & { currentTarget: HTMLInputElement }) =>
            session.setInstruction(event.currentTarget.value)}
        />
        <Btn small variant="cta" disabled={!canSend} onclick={send}
          >{sending ? "Sending…" : `Send ${count} comment${count === 1 ? "" : "s"} to agent`}</Btn
        >
      {/if}
    </div>
  </div>
</div>
