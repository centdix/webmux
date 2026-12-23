<script lang="ts">
  import StackMenu from "./StackMenu.svelte";
  import type { PrEntry } from "./types";
  import { topBarFrameClass, topBarSegmentClass } from "./TopBarButton.svelte";
  import { ciStatusDotClass, isApprovedPr, isChangesRequestedPr, isDraftPr, prLabel } from "./utils";

  /** One PR as a split button: the number opens it, CI opens its panel and comments their dialog. */
  let {
    pr,
    mobile = false,
    onCiClick,
    onReviewsClick,
  }: {
    pr: PrEntry;
    mobile?: boolean;
    onCiClick: (pr: PrEntry) => void;
    onReviewsClick: (pr: PrEntry) => void;
  } = $props();

  // The repo's name alone, without its owner: the title has both.
  let ref = $derived(`${pr.repo.slice(pr.repo.lastIndexOf("/") + 1)}#${pr.number}`);
  let isDraft = $derived(isDraftPr(pr));
  let iconClass = $derived(
    pr.state === "merged"
      ? "text-merged"
      : pr.state === "closed"
        ? "text-danger"
        : isDraft
          ? "text-muted"
          : "text-success",
  );
  let segment = $derived(`${topBarSegmentClass(mobile)} border-l border-edge/70`);

  let stackPosition = $derived(pr.stack ? pr.stack.layers.findIndex((layer) => layer.number === pr.number) + 1 : 0);
  let stackMenu = $state<{ x: number; y: number; trigger: HTMLElement } | null>(null);
  const MENU_GAP_PX = 4;

  function toggleStackMenu(event: MouseEvent & { currentTarget: HTMLButtonElement }): void {
    if (stackMenu) {
      stackMenu = null;
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    stackMenu = { x: rect.left, y: rect.bottom + MENU_GAP_PX, trigger: event.currentTarget };
  }
</script>

<div class="{topBarFrameClass(mobile, true)} overflow-hidden">
  <a
    href={pr.url}
    target="_blank"
    rel="noopener"
    class="{topBarSegmentClass(mobile)} text-primary"
    title={isDraft ? `Open draft ${prLabel(pr)}` : `Open ${prLabel(pr)}`}
  >
    <svg
      class={iconClass}
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      {#if pr.state === "merged"}
        <circle cx="18" cy="18" r="3" /><circle cx="6" cy="6" r="3" /><path d="M6 21V9a9 9 0 0 0 9 9" />
      {:else}
        <circle cx="6" cy="6" r="3" /><circle cx="18" cy="18" r="3" /><path d="M6 9v12" />
        {#if isDraft}<path d="M18 6v.01M18 11v.01" />{:else}<path d="M13 6h3a2 2 0 0 1 2 2v7" />{/if}
      {/if}
    </svg>
    <span>{ref}</span>
    {#if isApprovedPr(pr)}
      <svg
        class="text-success"
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2.5"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <title>PR approved</title>
        <path d="M20 6 9 17l-5-5" />
      </svg>
    {:else if isChangesRequestedPr(pr)}
      <svg
        class="text-danger"
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2.5"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <title>Changes requested</title>
        <path d="M18 6 6 18M6 6l12 12" />
      </svg>
    {/if}
    <svg
      class="text-muted"
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M7 17 17 7M7 7h10v10" />
    </svg>
  </a>

  {#if pr.ciChecks.length > 0}
    <button
      type="button"
      class="{segment} text-[11px] font-semibold text-muted hover:text-primary"
      title="View CI checks"
      aria-label={`View CI checks for ${prLabel(pr)}`}
      onclick={() => onCiClick(pr)}
    >
      <span class="h-[7px] w-[7px] rounded-full {ciStatusDotClass(pr.ciStatus)}"></span>
      CI
    </button>
  {/if}

  {#if pr.comments.length > 0}
    <button
      type="button"
      class="{segment} text-accent"
      title="Review PR comments"
      aria-label={`Review ${pr.comments.length} comments for ${prLabel(pr)}`}
      onclick={() => onReviewsClick(pr)}
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      </svg>
      <span class="text-[11px] font-semibold">{pr.comments.length}</span>
    </button>
  {/if}

  {#if pr.stack && stackPosition > 0}
    <button
      type="button"
      class="{segment} text-[11px] font-semibold {stackMenu ? 'bg-hover text-primary' : 'text-accent'}"
      title="Show the PR stack"
      aria-label={`Show the stack of ${prLabel(pr)}`}
      aria-haspopup="menu"
      aria-expanded={stackMenu !== null}
      onclick={toggleStackMenu}
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M12 3 3 8l9 5 9-5-9-5z" /><path d="m3 13 9 5 9-5" />
      </svg>
      {stackPosition}/{pr.stack.layers.length}
      <svg
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2.5"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>
  {/if}
</div>

{#if pr.stack && stackMenu}
  <StackMenu stack={pr.stack} current={pr.number} {...stackMenu} onclose={() => (stackMenu = null)} />
{/if}
