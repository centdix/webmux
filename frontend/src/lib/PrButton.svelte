<script lang="ts">
  import type { PrEntry } from "./types";
  import { ciStatusDotClass, isApprovedPr, isChangesRequestedPr, isDraftPr, prLabel } from "./utils";

  /** One PR as a split button: the number opens it, CI and comments open their dialogs. */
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

  let ref = $derived(pr.repo ? `${pr.repo}#${pr.number}` : `#${pr.number}`);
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
  let segment = $derived(
    `inline-flex items-center gap-1.5 border-l border-edge/70 transition-colors hover:bg-hover ${mobile ? "h-10 px-2.5" : "h-8 px-2"}`,
  );
</script>

<div
  class="inline-flex shrink-0 items-stretch overflow-hidden rounded-lg border border-edge/70 font-medium whitespace-nowrap {mobile
    ? 'text-[13px]'
    : 'text-[12.5px]'}"
>
  <a
    href={pr.url}
    target="_blank"
    rel="noopener"
    class="inline-flex items-center gap-1.5 text-primary no-underline transition-colors hover:bg-hover {mobile
      ? 'h-10 px-2.5'
      : 'h-8 px-2'}"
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
</div>
