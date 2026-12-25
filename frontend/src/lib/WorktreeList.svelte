<script lang="ts">
  import { untrack, type Snippet } from "svelte";
  import type {
    ActiveListRow,
    DropLine,
    PendingCreationInfo,
    PrEntry,
    ProjectSection,
    WorktreeInfo,
    WorktreeRef,
  } from "./types";
  import AgentStatusCount from "./AgentStatusCount.svelte";
  import ContextMenu from "./ContextMenu.svelte";
  import IconBtn from "./IconBtn.svelte";
  import LinkBtn from "./LinkBtn.svelte";
  import LoadError from "./LoadError.svelte";
  import MenuItem from "./MenuItem.svelte";
  import PrMark from "./PrMark.svelte";
  import ProjectSectionHeader from "./ProjectSectionHeader.svelte";
  import WorktreeStatusGlyph from "./WorktreeStatusGlyph.svelte";
  import {
    OVERFLOW_STATUS_BAR_STATUSES,
    OVERFLOW_STATUS_LABELS,
    countAgentStatusesIn,
    keysWithAgentStatus,
    listRowKey,
    reorderBlocks,
    type OverflowStatusBarStatus,
  } from "./worktree-list";
  import { shownRows } from "./project-sections";
  import { ReorderDrag } from "./reorder-drag.svelte";
  import { attentionLabel, attentionOf, creatingLabel, rowPr, type Attention } from "./worktree-status";
  import { refOf, worktreeKey } from "./worktree-ref";

  type RowPosition = "above" | "visible" | "below";

  // Worktree sets hold `worktreeKey`s; every callback gets the row's ref.
  let {
    sections,
    current,
    query,
    selected,
    removing,
    initializing,
    archiving,
    notified,
    favorites,
    nativeDrag,
    onselect,
    ontoggleproject,
    ontoggleunmanaged,
    ontogglearchived,
    onretry,
    oncreate,
    projectActions,
    onopen,
    onclose,
    onarchive,
    onremove,
    oneditlabel,
    oneditprofile,
    oncreatesubworktree,
    ontogglefavorite,
    onmoveproject,
    onmoveworktree,
  }: {
    /** Every project, its rows filtered by the search. */
    sections: ProjectSection[];
    /** Prefix of the current project. */
    current: string;
    /** The trimmed search, for the empty messages. */
    query: string;
    selected: WorktreeRef | null;
    removing: ReadonlySet<string>;
    initializing: ReadonlySet<string>;
    archiving: ReadonlySet<string>;
    notified: ReadonlySet<string>;
    favorites: ReadonlySet<string>;
    /** Projects and worktrees are dragged with a mouse, not from a long press. */
    nativeDrag: boolean;
    onselect: (ref: WorktreeRef) => void;
    /** The toggles and `oncreate` take the project's prefix. */
    ontoggleproject: (project: string) => void;
    ontoggleunmanaged: (project: string) => void;
    ontogglearchived: (project: string) => void;
    onretry: () => void;
    /** New worktree in a project, offered when it has none. */
    oncreate: (project: string) => void;
    /** Rendered in each project's header. */
    projectActions: Snippet<[ProjectSection]>;
    onopen: (ref: WorktreeRef) => void;
    onclose: (ref: WorktreeRef) => void;
    onarchive: (ref: WorktreeRef) => void;
    onremove: (ref: WorktreeRef) => void;
    oneditlabel: (ref: WorktreeRef) => void;
    oneditprofile: (ref: WorktreeRef) => void;
    oncreatesubworktree: (ref: WorktreeRef) => void;
    ontogglefavorite: (ref: WorktreeRef) => void;
    /** Both get the new order of the siblings, then the one that was dragged. */
    onmoveproject: (order: string[], prefix: string) => void;
    onmoveworktree: (order: string[], key: string) => void;
  } = $props();

  let selectedKey = $derived(selected ? worktreeKey(selected) : null);
  /** Worktree rows on screen, top to bottom (creations still naming their branch left out). */
  let rows = $derived(shownRows(sections));
  let selectedShown = $derived(rows.some((row) => worktreeKey(row.worktree) === selectedKey));

  /** A search hides some of the items to reorder. */
  let reorderable = $derived(!query);
  const projectDrag = new ReorderDrag({
    source: "[data-reorder-project]",
    keyAttribute: "data-project-section",
    blocksOf: () => sections.map(({ prefix }) => ({ key: prefix, rowKeys: [prefix] })),
    onmove: (order, prefix) => onmoveproject(order, prefix),
  });
  const worktreeDrag = new ReorderDrag({
    source: "[data-reorder-worktree]",
    keyAttribute: "data-worktree-key",
    blocksOf: (key) =>
      sections
        .flatMap(({ rows: { active, unmanaged, archived } }) => [active, unmanaged, archived])
        .flatMap((group) => reorderBlocks(group, key, favorites)),
    onmove: (order, key) => onmoveworktree(order, key),
  });

  let menu = $state<{ key: string; x: number; y: number; trigger: HTMLElement } | null>(null);
  let menuWorktree = $derived(menu ? rows.find((row) => worktreeKey(row.worktree) === menu?.key)?.worktree : undefined);
  // A menu whose row left the list (collapsed project, search) closes for good.
  $effect(() => {
    if (menu && !menuWorktree) menu = null;
  });

  /** Right-click opens at the pointer; the ⋯ button and the keyboard
   *  (Shift+F10, the ContextMenu key) under the button or row. A second click
   *  on ⋯ closes it. A long press opens nothing: it starts a drag. */
  function openMenu(event: MouseEvent, key: string): void {
    event.preventDefault();
    if (event.type === "contextmenu" && event instanceof PointerEvent && event.pointerType === "touch") return;
    if (!(event.currentTarget instanceof HTMLElement)) return;
    const trigger = event.currentTarget;
    if (event.type === "click" && menu?.trigger === trigger) {
      menu = null;
    } else if (event.type === "contextmenu" && (event.button === 2 || event.ctrlKey)) {
      menu = { key, x: event.clientX, y: event.clientY, trigger };
    } else {
      const rect = trigger.getBoundingClientRect();
      menu = { key, x: rect.left, y: rect.bottom + 2, trigger };
    }
  }

  function runMenuAction(ref: WorktreeRef, action: (ref: WorktreeRef) => void): void {
    menu = null;
    action(refOf(ref));
  }

  let listEl = $state<HTMLDivElement | null>(null);

  function rowElement(key: string): HTMLElement | undefined {
    return Array.from(listEl?.querySelectorAll<HTMLElement>("[data-worktree-key]") ?? []).find(
      (el) => el.dataset.worktreeKey === key,
    );
  }

  let rowPositions = $state<Map<string, RowPosition>>(new Map());
  let cycleCursor = $state<Record<string, string>>({});

  // Measure the sticky project header and the rendered bars (each sits 8px off
  // the header or the scroll edge) so the observer's margins occlude exactly
  // the band they cover.
  const BAR_OFFSET = 8;
  let topBarEl = $state<HTMLElement | null>(null);
  let bottomBarEl = $state<HTMLElement | null>(null);
  let headerHeight = $state(0);
  let topBarHeight = $state(0);
  let bottomBarHeight = $state(0);
  $effect(() => {
    sections.length;
    headerHeight = listEl?.querySelector<HTMLElement>("[data-project-header]")?.offsetHeight ?? 0;
  });
  $effect(() => {
    topBarHeight = topBarEl?.offsetHeight ?? 0;
  });
  $effect(() => {
    bottomBarHeight = bottomBarEl?.offsetHeight ?? 0;
  });
  let rootMargin = $derived(
    `-${headerHeight + (topBarHeight ? topBarHeight + BAR_OFFSET : 0)}px 0px -${bottomBarHeight ? bottomBarHeight + BAR_OFFSET : 0}px 0px`,
  );

  // The identity of the rows present, independent of per-row status churn — changes
  // only when rows are added or removed, not on every agent-status poll.
  let rowsIdentity = $derived(rows.map((row) => worktreeKey(row.worktree)).join("\n"));

  // Keep the selected row in view when it moves (keyboard, notification) or its project opens.
  $effect(() => {
    if (!selectedShown || !selectedKey) return;
    rowElement(selectedKey)?.scrollIntoView({ block: "nearest" });
  });

  // Track whether each row is scrolled above, into, or below the viewport so the
  // top/bottom floating bars can summarise the agent statuses hidden in each direction.
  $effect(() => {
    const root = listEl;
    if (!root) return;
    rowsIdentity; // re-observe only when rows are added/removed
    const margin = rootMargin; // and when the measured bar band changes

    // Drop tracking for rows that have left the list (untracked so scroll
    // updates to rowPositions don't re-run this effect and rebuild the observer).
    untrack(() => {
      const present = new Set(rows.map((row) => worktreeKey(row.worktree)));
      const pruned = new Map([...rowPositions].filter(([key]) => present.has(key)));
      if (pruned.size !== rowPositions.size) rowPositions = pruned;
    });

    const observer = new IntersectionObserver(
      (entries) => {
        const next = new Map(rowPositions);
        for (const entry of entries) {
          const target = entry.target;
          if (!(target instanceof HTMLElement)) continue;
          const key = target.dataset.worktreeKey;
          if (!key) continue;
          if (entry.isIntersecting) {
            next.set(key, "visible");
          } else {
            const rootTop = entry.rootBounds?.top ?? 0;
            next.set(key, entry.boundingClientRect.top < rootTop ? "above" : "below");
          }
        }
        rowPositions = next;
      },
      // Negative top/bottom margins keep rows tucked behind the floating bars counted as hidden.
      { root, rootMargin: margin, threshold: 0 },
    );
    for (const li of root.querySelectorAll("[data-worktree-key]")) {
      observer.observe(li);
    }
    return () => observer.disconnect();
  });

  function keysAt(position: RowPosition): Set<string> {
    const set = new Set<string>();
    for (const [key, value] of rowPositions) {
      if (value === position) set.add(key);
    }
    return set;
  }

  let aboveKeys = $derived(keysAt("above"));
  let belowKeys = $derived(keysAt("below"));
  let aboveCounts = $derived(countAgentStatusesIn(rows, aboveKeys, notified));
  let belowCounts = $derived(countAgentStatusesIn(rows, belowKeys, notified));
  let hasAbove = $derived(OVERFLOW_STATUS_BAR_STATUSES.some((s) => aboveCounts[s] > 0));
  let hasBelow = $derived(OVERFLOW_STATUS_BAR_STATUSES.some((s) => belowCounts[s] > 0));

  function cycleToStatus(status: OverflowStatusBarStatus, direction: "above" | "below"): void {
    const keys = keysWithAgentStatus(rows, status, direction === "above" ? aboveKeys : belowKeys, notified);
    // Cycle nearest-to-the-fold first: below rows are already in that order, above
    // rows need reversing so the first click lands on the row just above the fold.
    if (direction === "above") keys.reverse();
    if (keys.length === 0 || !listEl) return;
    const cursor = `${direction}:${status}`;
    // Advance from the last row we scrolled to; if it has since scrolled into
    // view (no longer in the list), indexOf is -1 and we restart from the first.
    const nextIndex = (keys.indexOf(cycleCursor[cursor] ?? "") + 1) % keys.length;
    const nextKey = keys[nextIndex];
    cycleCursor = { ...cycleCursor, [cursor]: nextKey };
    rowElement(nextKey)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  /** The title's "agent · profile" line, null when both are empty. */
  function agentProfileLine(row: Pick<WorktreeInfo, "agentLabel" | "agentName" | "profile">): string | null {
    return [row.agentLabel ?? row.agentName, row.profile].filter(Boolean).join(" · ") || null;
  }

  function rowTitle(wt: WorktreeInfo, attention: Attention, opening: boolean): string {
    return [
      wt.label || wt.creating ? wt.branch : null,
      agentProfileLine(wt),
      opening ? "Opening…" : attentionLabel(attention, wt),
    ]
      .filter((line) => line !== null)
      .join("\n");
  }

  function pendingRowTitle(pending: PendingCreationInfo): string {
    return [agentProfileLine(pending), creatingLabel(pending.phase)].filter((line) => line !== null).join("\n");
  }

  /** What a row shows; `target` is null for a creation still naming its branch. */
  interface RowView {
    target: { wt: WorktreeInfo; key: string } | null;
    isBusy: boolean;
    attention: Attention;
    dim: boolean;
    pr: PrEntry | null;
    name: string;
    title: string;
  }

  function rowView(row: ActiveListRow): RowView {
    switch (row.kind) {
      case "pending":
        return {
          target: null,
          isBusy: false,
          attention: "creating",
          dim: true,
          pr: null,
          name: creatingLabel(row.pending.phase),
          title: pendingRowTitle(row.pending),
        };
      case "worktree": {
        const wt = row.worktree;
        const key = worktreeKey(wt);
        const isInitializing = initializing.has(key);
        const attention = isInitializing ? "creating" : attentionOf(wt, notified);
        return {
          target: { wt, key },
          isBusy: removing.has(key) || isInitializing,
          attention,
          dim: attention === "closed" || attention === "creating" || wt.archived,
          pr: rowPr(wt),
          name: wt.creating ? attentionLabel(attention, wt) : (wt.label ?? wt.branch),
          title: rowTitle(wt, attention, isInitializing),
        };
      }
    }
  }
</script>

<div class="relative flex min-h-0 flex-1 flex-col">
  <div
    bind:this={listEl}
    class="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2 pointer-coarse:select-none"
    {@attach projectDrag.listen}
    {@attach worktreeDrag.listen}
  >
    {#if query && sections.length === 0}
      <p class="px-3 py-4 text-center text-xs text-muted">No matches for "{query}".</p>
    {/if}
    {#each sections as section (section.prefix)}
      {@const { prefix, rows: projectRows } = section}
      {@const bodyId = `project-worktrees-${prefix}`}
      <section
        class="relative not-first:mt-2 {projectDrag.dragged === prefix ? 'opacity-50' : ''}"
        aria-label={section.name}
        data-project-section={prefix}
      >
        {@render dropLine(projectDrag.edgeOf(prefix))}
        <ProjectSectionHeader
          header={section}
          open={section.open}
          current={prefix === current && !selectedShown}
          {bodyId}
          {reorderable}
          {nativeDrag}
          ontoggle={() => ontoggleproject(prefix)}
        >
          {@render projectActions(section)}
        </ProjectSectionHeader>
        {#if section.open}
          <div id={bodyId} class="ml-3.5 border-l border-edge pl-1.5">
            {#if section.error !== null}
              <LoadError
                title="Couldn't load worktrees"
                error={section.error}
                {onretry}
                class="m-1 mb-2"
                data-project-error
              />
            {/if}
            {#if projectRows.active.length === 0 && section.error === null}
              <p class="flex flex-wrap items-center gap-x-2 px-1.5 py-1.5 text-xs text-muted">
                {#if query}
                  No active matches for "{query}".
                {:else if projectRows.archived.length > 0}
                  No active worktrees.
                {:else}
                  {projectRows.unmanaged.length > 0 ? "No webmux worktrees yet." : "No worktrees yet."}
                  <LinkBtn onclick={() => oncreate(prefix)}>New worktree</LinkBtn>
                {/if}
              </p>
            {/if}
            <ul class="list-none" aria-label="Worktrees">
              {#each projectRows.active as row (listRowKey(row))}
                {@render worktreeRow(row)}
              {/each}
            </ul>
            {@render foldedGroup("Unmanaged", projectRows.unmanaged, section.showUnmanaged, () =>
              ontoggleunmanaged(prefix),
            )}
            {@render foldedGroup("Archived", projectRows.archived, section.showArchived, () =>
              ontogglearchived(prefix),
            )}
          </div>
        {/if}
      </section>
    {/each}
  </div>
  {#if hasAbove}
    <div
      bind:this={topBarEl}
      class="pointer-events-none absolute inset-x-0 flex justify-center"
      style:top="{headerHeight + BAR_OFFSET}px"
    >
      {@render statusBar(aboveCounts, "above")}
    </div>
  {/if}
  {#if hasBelow}
    <div bind:this={bottomBarEl} class="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
      {@render statusBar(belowCounts, "below")}
    </div>
  {/if}
</div>

{#if menu && menuWorktree}
  {@const wt = menuWorktree}
  {@const key = menu.key}
  {@const isCreating = wt.creating}
  {@const isFavorite = favorites.has(key)}
  <ContextMenu x={menu.x} y={menu.y} label={wt.label ?? wt.branch} trigger={menu.trigger} onclose={() => (menu = null)}>
    {#if wt.mux === "✓"}
      <MenuItem disabled={isCreating} onclick={() => runMenuAction(wt, onclose)}>Close</MenuItem>
    {:else}
      <MenuItem disabled={isCreating || initializing.has(key)} onclick={() => runMenuAction(wt, onopen)}>Open</MenuItem>
    {/if}
    <MenuItem onclick={() => runMenuAction(wt, ontogglefavorite)}>
      {isFavorite ? "Remove from favorites" : "Add to favorites"}
    </MenuItem>
    <MenuItem onclick={() => runMenuAction(wt, oneditlabel)}>Edit label…</MenuItem>
    <MenuItem disabled={isCreating} onclick={() => runMenuAction(wt, oneditprofile)}>Change profile…</MenuItem>
    <MenuItem disabled={isCreating} onclick={() => runMenuAction(wt, oncreatesubworktree)}>Create sub-worktree</MenuItem
    >
    <div class="my-1 border-t border-edge"></div>
    <MenuItem disabled={isCreating || archiving.has(key)} onclick={() => runMenuAction(wt, onarchive)}>
      {wt.archived ? "Restore" : "Archive"}
    </MenuItem>
    <MenuItem danger onclick={() => runMenuAction(wt, onremove)}>Remove</MenuItem>
  </ContextMenu>
{/if}

<!-- A creation still naming its branch renders through the same markup, as a
     disabled row, so it keeps its elements once its worktree exists. -->
{#snippet foldedGroup(title: string, groupRows: ActiveListRow[], open: boolean, ontoggle: () => void)}
  {#if groupRows.length > 0}
    <button
      type="button"
      class="flex h-7 w-full pointer-coarse:h-10 cursor-pointer items-center gap-1.5 rounded-md pl-2 text-left text-[11px] text-muted hover:bg-hover"
      aria-expanded={open}
      onclick={ontoggle}
    >
      <svg
        width="10"
        height="10"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        class="shrink-0 opacity-60 transition-transform {open ? '' : '-rotate-90'}"
        aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg
      >
      {title} ({groupRows.length})
    </button>
    {#if open}
      <ul class="list-none" aria-label="{title} worktrees">
        {#each groupRows as row (listRowKey(row))}
          {@render worktreeRow(row)}
        {/each}
      </ul>
    {/if}
  {/if}
{/snippet}

{#snippet dropLine(edge: DropLine["edge"] | null)}
  {#if edge}
    <div
      class="pointer-events-none absolute inset-x-0 z-[2] h-0.5 rounded-full bg-accent {edge === 'top'
        ? '-top-px'
        : '-bottom-px'}"
      data-drop-line={edge}
    ></div>
  {/if}
{/snippet}

{#snippet worktreeRow(row: ActiveListRow)}
  {@const { target, isBusy, attention, dim, pr, name, title } = rowView(row)}
  {@const isActive = target !== null && target.key === selectedKey}
  <li
    data-worktree-key={target?.key}
    draggable={reorderable && nativeDrag && target !== null}
    data-reorder-worktree={reorderable && target ? "" : undefined}
    class="group relative scroll-mt-10 rounded-md pointer-coarse:scroll-mt-12 {isActive
      ? 'bg-active shadow-[inset_2px_0_0_var(--color-accent)]'
      : target
        ? 'hover:bg-hover'
        : ''} {isBusy ? 'pointer-events-none opacity-40' : ''} {target && worktreeDrag.dragged === target.key
      ? 'opacity-50'
      : ''}"
  >
    {#if target}{@render dropLine(worktreeDrag.edgeOf(target.key))}{/if}
    <div class="flex min-h-8 items-center pointer-coarse:min-h-11">
      <button
        type="button"
        disabled={isBusy || !target}
        class="flex min-h-8 min-w-0 flex-1 cursor-pointer pointer-coarse:min-h-11 items-center gap-1.5 pr-1 text-left text-[13px] text-primary disabled:cursor-default"
        style="padding-left:{6 + row.depth * 14}px"
        {title}
        aria-current={isActive ? "true" : undefined}
        onclick={() => {
          if (!target) return;
          menu = null;
          onselect(refOf(target.wt));
        }}
        oncontextmenu={(event: MouseEvent) => {
          if (target) openMenu(event, target.key);
        }}
      >
        <WorktreeStatusGlyph {attention} />
        <span class="min-w-0 flex-1 truncate {dim ? 'text-muted' : ''} {attention === 'creating' ? 'italic' : ''}"
          >{name}</span
        >
        {#if target && favorites.has(target.key)}<span class="shrink-0 text-[10px] text-warning/80" aria-hidden="true"
            >★</span
          >{/if}
        {#if pr}<PrMark {pr} />{/if}
      </button>
      {#if target}
        <IconBtn
          icon="more"
          label="Actions for {target.wt.branch}"
          title="Worktree actions"
          class="mr-0.5"
          disabled={isBusy}
          aria-expanded={menu?.key === target.key}
          onclick={(event) => openMenu(event, target.key)}
        />
      {/if}
    </div>
  </li>
{/snippet}

{#snippet statusBar(counts: Record<OverflowStatusBarStatus, number>, direction: "above" | "below")}
  <!-- Lets a drag reach the rows behind it. -->
  <div
    class="{worktreeDrag.dragged === null
      ? 'pointer-events-auto'
      : ''} flex items-center gap-1 rounded-full border border-edge bg-surface/90 px-1.5 py-1 shadow-lg backdrop-blur"
  >
    {#each OVERFLOW_STATUS_BAR_STATUSES as status (status)}
      {#if counts[status] > 0}
        <button
          type="button"
          class="flex cursor-pointer items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] tabular-nums hover:bg-hover"
          title={`Scroll to next ${OVERFLOW_STATUS_LABELS[status]} worktree ${direction}`}
          onclick={() => cycleToStatus(status, direction)}
        >
          <AgentStatusCount {status} count={counts[status]} />
        </button>
      {/if}
    {/each}
  </div>
{/snippet}
