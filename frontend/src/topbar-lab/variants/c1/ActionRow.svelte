<script lang="ts">
  import { tick } from "svelte";
  import Icon from "../../Icon.svelte";
  import Popover from "../../Popover.svelte";
  import type { LinkedRepoInfo, WorktreeInfo } from "../../../lib/types";
  import { TONE_TINT } from "../tabs/surfaces";
  import PrButton from "./PrButton.svelte";

  let {
    worktree,
    linkedRepos,
    mobile,
    act,
  }: { worktree: WorktreeInfo; linkedRepos: LinkedRepoInfo[]; mobile: boolean; act: (action: string) => void } =
    $props();

  const FAKE_ARTIFACTS = ["docs/topbar-plan.md", "reports/e2e-run.html"];

  let linked = $derived(new Set(linkedRepos.map((r) => r.alias)));
  let prs = $derived([...worktree.prs].sort((a, b) => Number(linked.has(a.repo)) - Number(linked.has(b.repo))));
  let services = $derived(worktree.services.filter((s) => s.running && s.port));
  let hasItems = $derived(prs.length > 0 || services.length > 0 || worktree.dirty || worktree.unpushed);

  let scroller = $state<HTMLDivElement>();
  let fadeStart = $state(false);
  let fadeEnd = $state(false);
  function updateFades(): void {
    if (!scroller) return;
    fadeStart = scroller.scrollLeft > 2;
    fadeEnd = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 2;
  }
  $effect(() => {
    void worktree;
    void tick().then(updateFades);
  });
  let mask = $derived(
    `linear-gradient(to right, ${fadeStart ? "transparent" : "black"} 0, black 24px, black calc(100% - 24px), ${fadeEnd ? "transparent" : "black"} 100%)`,
  );

  let ghost = $derived(
    `inline-flex shrink-0 snap-start items-center gap-1.5 rounded-lg font-medium whitespace-nowrap text-muted transition-colors duration-150 hover:bg-hover hover:text-primary ${
      mobile ? "h-10 px-3 text-[13px]" : "h-8 px-2.5 text-[12.5px]"
    }`,
  );
  const divider = "mx-1 h-4 w-px shrink-0 bg-edge";
</script>

<svelte:window onresize={updateFades} />

{#snippet artifactsButton()}
  <Popover width="16rem" align={mobile || hasItems ? "right" : "left"}>
    {#snippet trigger(toggle)}
      <button type="button" class={ghost} title="Plans and reports the agent wrote" onclick={toggle}>
        <Icon name="files" size={mobile ? 15 : 14} />
        <span>{mobile ? "Files" : "Artifacts"}</span>
        <Icon name="chevron-down" size={12} />
      </button>
    {/snippet}
    {#snippet children(close)}
      <div class="flex flex-col p-1.5">
        {#each FAKE_ARTIFACTS as path (path)}
          <button
            type="button"
            class="flex items-center gap-2 rounded-md px-2.5 text-left text-[12.5px] text-primary hover:bg-hover {mobile
              ? 'h-11'
              : 'h-8'}"
            onclick={() => {
              act(`Open ${path}`);
              close();
            }}
          >
            <Icon name="files" size={13} class="text-muted" />
            <span class="truncate font-mono text-[11.5px]">{path}</span>
          </button>
        {/each}
      </div>
    {/snippet}
  </Popover>
{/snippet}

<div class="flex items-center {mobile ? 'pb-1.5' : 'pb-2'}">
  <div
    bind:this={scroller}
    class="row-scroll min-w-0 {mobile ? 'flex-1 overflow-x-auto snap-x snap-mandatory scroll-px-3' : 'flex-1'}"
    style={mobile ? `mask-image:${mask};-webkit-mask-image:${mask}` : ""}
    onscroll={updateFades}
  >
    <div class="flex items-center gap-1 {mobile ? 'w-max px-2' : 'flex-wrap px-3'}">
      {#if worktree.dirty || worktree.unpushed}
        <button
          type="button"
          class={ghost}
          title={worktree.dirty ? "Uncommitted changes — open diff" : "Unpushed commits — open diff"}
          onclick={() => act("Open diff")}
        >
          <Icon name="code" size={mobile ? 15 : 14} />
          <span>Changes</span>
          <span
            class="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[10px] leading-none font-semibold {TONE_TINT[
              worktree.dirty ? 'warning' : 'accent'
            ]}">{worktree.dirty ? "±" : "↑"}</span
          >
        </button>
      {/if}

      {#if prs.length > 0}
        {#if worktree.dirty || worktree.unpushed}<span class={divider} aria-hidden="true"></span>{/if}
        <div class="flex shrink-0 items-center gap-1.5">
          {#each prs as pr (`${pr.repo}#${pr.number}`)}
            <PrButton {pr} {mobile} {act} />
          {/each}
        </div>
      {/if}

      {#if services.length > 0}
        <span class={divider} aria-hidden="true"></span>
        {#each services as svc (svc.name)}
          <a
            href={svc.url ?? `http://localhost:${svc.port}`}
            target="_blank"
            rel="noopener"
            class="{ghost} no-underline"
            title="Open {svc.name} preview on port {svc.port}"
            onclick={(e) => {
              e.preventDefault();
              act(`Open ${svc.name} preview :${svc.port}`);
            }}
          >
            <span class="h-[7px] w-[7px] rounded-full bg-success"></span>
            <span
              >{svc.name}{#if !mobile}<span class="ml-0.5 font-mono text-[11px] text-muted">:{svc.port}</span
                >{/if}</span
            >
            <Icon name="external" size={11} />
          </a>
        {/each}
      {/if}

      {#if !mobile}
        {#if hasItems}<span class={divider} aria-hidden="true"></span>{/if}
        {@render artifactsButton()}
      {/if}
    </div>
  </div>
  {#if mobile}
    <!-- Outside the scroller so its popover is not clipped. -->
    {#if hasItems}<span class="mx-0.5 h-4 w-px shrink-0 bg-edge" aria-hidden="true"></span>{/if}
    <div class="shrink-0 pr-1.5">{@render artifactsButton()}</div>
  {/if}
</div>

<style>
  .row-scroll {
    scrollbar-width: none;
  }
  .row-scroll::-webkit-scrollbar {
    display: none;
  }
</style>
