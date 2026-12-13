<script lang="ts">
  import Icon from "../../Icon.svelte";
  import type { LinkedRepoInfo, PrEntry, WorktreeInfo } from "../../../lib/types";
  import { TONE_BG, TONE_TEXT, type Tone } from "../tabs/surfaces";

  /** The subline under the title: small typographic link-buttons, each doing its action directly. */
  let {
    worktree,
    linkedRepos,
    mobile = false,
    act,
  }: {
    worktree: WorktreeInfo;
    linkedRepos: LinkedRepoInfo[];
    mobile?: boolean;
    act: (action: string) => void;
  } = $props();

  let linked = $derived(new Set(linkedRepos.map((r) => r.alias)));
  let prs = $derived([...worktree.prs].sort((a, b) => Number(linked.has(a.repo)) - Number(linked.has(b.repo))));
  let services = $derived(worktree.services.filter((s) => s.port));

  let agentText = $derived.by(() => {
    const who = worktree.agentLabel ?? "Agent";
    if (worktree.agentWaiting || worktree.agent === "waiting") return `${who} needs you`;
    if (worktree.agent === "working") return `${who} working ${worktree.elapsed}`;
    return `${who} idle`;
  });

  function ref(pr: PrEntry): string {
    return pr.repo ? `${pr.repo}#${pr.number}` : `#${pr.number}`;
  }
  function prTone(pr: PrEntry): Tone {
    if (pr.state === "merged") return "merged";
    if (pr.state === "closed") return "danger";
    if (pr.isDraft) return "muted";
    return "success";
  }
  function prIcon(pr: PrEntry): "pr" | "pr-merged" | "pr-draft" {
    return pr.state === "merged" ? "pr-merged" : pr.isDraft ? "pr-draft" : "pr";
  }
  function ci(pr: PrEntry): { tone: Tone; label: string } | null {
    if (pr.state !== "open" || pr.ciStatus === "none") return null;
    if (pr.ciStatus === "failed") return { tone: "danger", label: "CI failed" };
    if (pr.ciStatus === "pending") return { tone: "warning", label: "CI running" };
    return { tone: "success", label: "CI passed" };
  }

  const link =
    "inline-flex shrink-0 items-center gap-1 rounded-sm decoration-muted/50 underline-offset-2 transition-colors hover:text-primary hover:underline";
</script>

<div class="links flex min-w-0 items-center gap-1.5 text-[11.5px] leading-5 fade overflow-x-auto">
  {#if worktree.label && !mobile}
    <button
      type="button"
      class="{link} min-w-0 font-mono text-muted"
      title="Copy branch"
      onclick={() => act("Copy branch")}
    >
      <Icon name="branch" size={11} />
      <span class="truncate {mobile ? 'max-w-40' : 'max-w-56'}">{worktree.branch}</span>
    </button>
  {/if}
  {#if !mobile || worktree.agentWaiting}
    <span class="shrink-0 whitespace-nowrap {worktree.agentWaiting ? 'text-warning' : 'text-muted'}">{agentText}</span>
  {/if}

  {#each prs as pr (ref(pr))}
    {@const c = ci(pr)}
    <span class="inline-flex shrink-0 items-center gap-1">
      <a
        href={pr.url}
        target="_blank"
        rel="noopener"
        class="{link} font-medium text-muted"
        title="Open PR {ref(pr)} on GitHub"
        onclick={(e) => {
          e.preventDefault();
          act(`Open PR ${ref(pr)}`);
        }}
      >
        <Icon name={prIcon(pr)} size={12} class={TONE_TEXT[prTone(pr)]} />
        <span class="text-primary">{ref(pr)}</span>
        <Icon name="external" size={10} class="opacity-60" />
      </a>
      {#if c}
        <button
          type="button"
          class="inline-flex h-4 w-4 items-center justify-center rounded-full hover:bg-hover"
          title="{c.label} — view checks"
          aria-label="{c.label} for {ref(pr)}"
          onclick={() => act(`CI checks of ${ref(pr)}`)}
        >
          <span class="h-1.5 w-1.5 rounded-full {TONE_BG[c.tone]} {c.tone === 'warning' ? 'animate-pulse' : ''}"></span>
        </button>
      {/if}
      {#if pr.reviewDecision === "approved"}
        <span class="text-success" title="Approved"><Icon name="check" size={11} /></span>
      {/if}
      {#if pr.comments.length > 0}
        <button
          type="button"
          class="{link} {pr.reviewDecision === 'changes_requested' ? 'text-danger' : 'text-muted'}"
          title="{pr.comments.length} comments{pr.reviewDecision === 'changes_requested' ? ' · changes requested' : ''}"
          onclick={() => act(`Comments of ${ref(pr)}`)}
        >
          <Icon name="comment" size={11} />{pr.comments.length}
        </button>
      {/if}
    </span>
  {/each}

  {#if worktree.dirty || worktree.unpushed}
    <button type="button" class="{link} text-warning" title="Open the diff" onclick={() => act("Open diff")}>
      <span class="font-mono">{worktree.dirty ? "±" : "↑"}</span>{worktree.dirty ? "Changes" : "Unpushed"}
    </button>
  {/if}

  {#each services as svc (svc.name)}
    <button
      type="button"
      class="{link} text-muted {svc.running ? '' : 'opacity-60'}"
      title={svc.running ? `Open ${svc.name} on port ${svc.port}` : `${svc.name} is not running`}
      onclick={() => act(`Open ${svc.name} :${svc.port}`)}
    >
      <span class="h-1.5 w-1.5 rounded-full {svc.running ? 'bg-success' : 'border border-muted'}"></span>
      <span>{svc.name}</span><span class="font-mono opacity-70">:{svc.port}</span>
    </button>
  {/each}

  <button
    type="button"
    class="{link} text-muted"
    title="Plans and reports the agent wrote"
    onclick={() => act("Artifacts")}
  >
    <Icon name="files" size={11} />Artifacts
  </button>
</div>

<style>
  .links {
    scrollbar-width: none;
  }
  .links::-webkit-scrollbar {
    display: none;
  }
  .links > :global(* + *)::before {
    content: "·";
    margin-right: 0.375rem;
    color: color-mix(in srgb, var(--color-muted) 40%, transparent);
    text-decoration: none;
    display: inline-block;
  }
  .fade {
    mask-image: linear-gradient(to right, black calc(100% - 24px), transparent);
  }
</style>
