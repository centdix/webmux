<script lang="ts">
  import type { Snippet } from "svelte";
  import ChatIcon from "./ChatIcon.svelte";
  import type { ToolIconName } from "./agent-chat-timeline";

  /** One line of the agent's work log (a tool call, a thought); a click unfolds its details.
   *  With `peek`, the details always show, cut to two lines while folded. */
  let {
    icon,
    label,
    meta = null,
    mono = false,
    live = false,
    failed = false,
    peek = false,
    open = $bindable(false),
    ontoggle,
    children,
  }: {
    icon: ToolIconName;
    label: string;
    /** Muted text after the label (a subagent's type and step count). */
    meta?: string | null;
    mono?: boolean;
    /** The work is in progress: the label shimmers. */
    live?: boolean;
    failed?: boolean;
    peek?: boolean;
    open?: boolean;
    /** The user opened or closed the row. */
    ontoggle?: (open: boolean) => void;
    children: Snippet;
  } = $props();

  // The details mount on first open (a diff is costly), then stay for the fold animation.
  let toggled = false;
  let rendered = $derived(open || toggled);

  function toggle(): void {
    toggled = true;
    open = !open;
    ontoggle?.(open);
  }
</script>

<div class="min-w-0">
  <button
    type="button"
    class="group/row flex min-h-6 w-full min-w-0 cursor-pointer items-center gap-1.5 text-left text-sm text-muted"
    aria-expanded={open}
    onclick={toggle}
  >
    <span class="flex size-6 shrink-0 items-center justify-center text-muted"><ChatIcon name={icon} /></span>
    <span
      class="min-w-0 truncate {mono ? 'font-mono text-xs' : ''} {live
        ? 'live-shine'
        : open
          ? 'text-primary'
          : 'text-muted transition-colors group-hover/row:text-primary'}"
      title={label}>{label}</span
    >
    {#if meta}
      <span class="shrink-0 text-xs text-muted/70 tabular-nums">{meta}</span>
    {/if}
    {#if failed}
      <ChatIcon name="x" size={14} class="text-danger" />
    {/if}
  </button>
  {#if peek}
    <div class="ms-7.5 pb-1 text-xs leading-relaxed text-muted/80 {open ? '' : 'line-clamp-2'}">
      {@render children()}
    </div>
  {:else}
    <div
      class="grid transition-[grid-template-rows] duration-200 ease-(--ease-drawer) {open
        ? 'grid-rows-[1fr]'
        : 'grid-rows-[0fr]'}"
      inert={!open}
    >
      <div class="min-h-0 overflow-hidden">
        {#if rendered}
          <div class="ms-7.5 flex flex-col gap-1.5 pt-0.5 pb-2">{@render children()}</div>
        {/if}
      </div>
    </div>
  {/if}
</div>
