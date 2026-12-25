<script lang="ts">
  import type { Snippet } from "svelte";
  import { projectHeaderTitle } from "./project-sections";
  import type { ProjectHeader } from "./types";

  let {
    header,
    open,
    current,
    bodyId,
    reorderable,
    nativeDrag,
    ontoggle,
    children,
  }: {
    header: ProjectHeader;
    open: boolean;
    /** The project is the current one and no row on screen shows it. */
    current: boolean;
    /** Id of what the header opens. */
    bodyId: string;
    /** The header can be dragged to move its project. */
    reorderable: boolean;
    /** It is dragged with a mouse, not from a long press. */
    nativeDrag: boolean;
    ontoggle: () => void;
    /** The project's actions, after its name. */
    children: Snippet;
  } = $props();

  let title = $derived(projectHeaderTitle(header));
</script>

<div
  class="sticky top-0 z-[1] flex has-[[data-popup-menu]]:z-10 h-9 items-center gap-0.5 bg-sidebar pointer-coarse:h-11"
  data-project-header={header.prefix}
>
  <button
    type="button"
    draggable={reorderable && nativeDrag}
    data-reorder-project={reorderable ? "" : undefined}
    class="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1 text-left text-[13px] font-semibold text-primary pointer-coarse:h-11 {current
      ? 'bg-active'
      : 'hover:bg-hover'}"
    {title}
    aria-label={title}
    aria-expanded={open}
    aria-controls={open ? bodyId : undefined}
    aria-current={current ? "true" : undefined}
    onclick={ontoggle}
  >
    <span
      class="inline-flex h-[22px] min-w-[22px] shrink-0 items-center justify-center rounded-md px-0.5 text-[9px] font-bold {header.error !==
      null
        ? 'bg-danger/15 text-danger'
        : header.tint}">{header.initials}</span
    >
    <span class="min-w-0 flex-1 truncate">{header.name}</span>
    {#if header.running}
      <span class="h-[7px] w-[7px] shrink-0 rounded-full bg-success" data-project-badge="running"></span>
    {/if}
    {#if header.error !== null}
      {@render badge("error", "bg-danger", "!")}
    {:else if header.needsYou > 0}
      {@render badge("needs-you", "bg-warning", header.needsYou)}
    {/if}
  </button>
  {@render children()}
</div>

{#snippet badge(kind: "error" | "needs-you", background: string, content: string | number)}
  <span
    class="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-bold text-surface tabular-nums {background}"
    data-project-badge={kind}>{content}</span
  >
{/snippet}
