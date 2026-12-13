<script lang="ts">
  import Icon, { type IconName } from "../../Icon.svelte";
  import type { PrEntry } from "../../../lib/types";
  import { TONE_BG, TONE_TEXT, TONE_TINT, type Tone } from "../tabs/surfaces";

  /** One PR as a split button: the number opens it, CI and comments open their dialogs. */
  let { pr, mobile, act }: { pr: PrEntry; mobile: boolean; act: (action: string) => void } = $props();

  let ref = $derived(pr.repo ? `${pr.repo}#${pr.number}` : `#${pr.number}`);
  let icon = $derived<IconName>(pr.state === "merged" ? "pr-merged" : pr.isDraft ? "pr-draft" : "pr");
  let tone = $derived<Tone>(
    pr.state === "merged" ? "merged" : pr.state === "closed" ? "danger" : pr.isDraft ? "muted" : "success",
  );
  let ci = $derived.by((): { tone: Tone; label: string; pulse: boolean } | null => {
    if (pr.state !== "open" || pr.ciChecks.length === 0) return null;
    if (pr.ciStatus === "failed") return { tone: "danger", label: "CI failed", pulse: false };
    if (pr.ciStatus === "pending") return { tone: "warning", label: "CI running", pulse: true };
    if (pr.ciStatus === "success") return { tone: "success", label: "CI passed", pulse: false };
    return null;
  });
  let review = $derived(
    pr.reviewDecision === "approved" ? "approved" : pr.reviewDecision === "changes_requested" ? "changes" : null,
  );

  let seg = $derived(
    `inline-flex items-center gap-1.5 transition-colors duration-150 hover:bg-hover ${mobile ? "h-10 px-2.5" : "h-8 px-2"}`,
  );
</script>

<div
  class="inline-flex shrink-0 snap-start items-stretch overflow-hidden rounded-lg border border-edge/70 text-[12.5px] font-medium whitespace-nowrap {mobile
    ? 'text-[13px]'
    : ''}"
>
  <a
    href={pr.url}
    target="_blank"
    rel="noopener"
    class="{seg} pl-2.5 text-primary no-underline"
    title="Open {ref} on GitHub{pr.isDraft ? ' (draft)' : ''}"
    onclick={(e) => {
      e.preventDefault();
      act(`Open PR ${ref} on GitHub`);
    }}
  >
    <Icon name={icon} size={mobile ? 15 : 14} class={TONE_TEXT[tone]} />
    <span>{ref}</span>
    {#if review === "approved"}
      <Icon name="check" size={12} class="text-success" />
    {:else if review === "changes"}
      <Icon name="x" size={12} class="text-danger" />
    {/if}
    <Icon name="external" size={11} class="text-muted" />
  </a>
  {#if ci}
    <button
      type="button"
      class="{seg} border-l border-edge/70 {TONE_TEXT[ci.tone]}"
      title="{ci.label} — view checks"
      aria-label="{ci.label} for {ref}"
      onclick={() => act(`CI checks ${ref}`)}
    >
      <span class="h-[7px] w-[7px] rounded-full {TONE_BG[ci.tone]} {ci.pulse ? 'ci-pulse' : ''}"></span>
      {#if !mobile}<span class="text-[10.5px] font-semibold tracking-wide uppercase">CI</span>{/if}
    </button>
  {/if}
  {#if pr.comments.length > 0}
    <button
      type="button"
      class="{seg} border-l border-edge/70"
      title="{pr.comments.length} review comments"
      aria-label="{pr.comments.length} comments for {ref}"
      onclick={() => act(`Comments ${ref}`)}
    >
      <span
        class="inline-flex h-[18px] min-w-[18px] items-center justify-center gap-1 rounded-full px-1.5 text-[10px] leading-none font-semibold tabular-nums {TONE_TINT[
          review === 'changes' ? 'danger' : 'accent'
        ]}"
      >
        <Icon name="comment" size={10} />{pr.comments.length}
      </span>
    </button>
  {/if}
</div>

<style>
  .ci-pulse {
    animation: ci-pulse 1.4s ease-in-out infinite;
  }
  @keyframes ci-pulse {
    50% {
      opacity: 0.35;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .ci-pulse {
      animation: none;
    }
  }
</style>
