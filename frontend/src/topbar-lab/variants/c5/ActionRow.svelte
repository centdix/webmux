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
    inline = false,
    act,
  }: {
    worktree: WorktreeInfo;
    linkedRepos: LinkedRepoInfo[];
    mobile: boolean;
    inline?: boolean;
    act: (action: string) => void;
  } = $props();

  const FAKE_ARTIFACTS = ["docs/topbar-plan.md", "reports/e2e-run.html"];

  let linked = $derived(new Set(linkedRepos.map((r) => r.alias)));
  let prs = $derived([...worktree.prs].sort((a, b) => Number(linked.has(a.repo)) - Number(linked.has(b.repo))));
  let services = $derived(worktree.services.filter((s) => s.port));
  let runningCount = $derived(services.filter((s) => s.running).length);
  let hasItems = $derived(prs.length > 0 || worktree.dirty || worktree.unpushed);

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

{#snippet servicesButton()}
  <Popover width="15rem" align="right">
    {#snippet trigger(toggle)}
      <button type="button" class={ghost} title="Services of this worktree" onclick={toggle}>
        <span class="h-[7px] w-[7px] rounded-full {runningCount > 0 ? 'bg-success' : 'bg-muted'}"></span>
        {#if !mobile}<span>Services</span>{/if}
        <span class="rounded-full bg-hover px-1.5 text-[10.5px] leading-[16px] font-semibold text-primary"
          >{runningCount}/{services.length}</span
        >
        <Icon name="chevron-down" size={12} />
      </button>
    {/snippet}
    {#snippet children(close)}
      <div class="flex flex-col p-1.5">
        <div class="px-2.5 pt-1 pb-1.5 text-[11px] font-medium text-muted">Services</div>
        {#each services as svc (svc.name)}
          <button
            type="button"
            class="flex items-center gap-2 rounded-md px-2.5 text-left text-[12.5px] hover:bg-hover disabled:cursor-default disabled:hover:bg-transparent {mobile
              ? 'h-11'
              : 'h-8'} {svc.running ? 'text-primary' : 'text-muted'}"
            disabled={!svc.running}
            onclick={() => {
              act(`Open ${svc.name} preview :${svc.port}`);
              close();
            }}
          >
            <span class="h-[7px] w-[7px] shrink-0 rounded-full {svc.running ? 'bg-success' : 'bg-muted/50'}"></span>
            <span class="flex-1 truncate">{svc.name}</span>
            <span class="font-mono text-[11px] text-muted">:{svc.port}</span>
            {#if svc.running}<Icon name="external" size={11} class="text-muted" />{:else}<span class="text-[10.5px]"
                >stopped</span
              >{/if}
          </button>
        {/each}
      </div>
    {/snippet}
  </Popover>
{/snippet}

{#if inline}
  <div class="flex min-w-0 items-center gap-1">
    <div
      bind:this={scroller}
      class="row-scroll min-w-0 overflow-x-auto"
      style="mask-image:{mask};-webkit-mask-image:{mask}"
      onscroll={updateFades}
    >
      <div class="flex w-max items-center gap-1">
        {#if worktree.dirty || worktree.unpushed}
          <button
            type="button"
            class={ghost}
            title={worktree.dirty ? "Uncommitted changes — open diff" : "Unpushed commits — open diff"}
            onclick={() => act("Open diff")}
          >
            <Icon name="code" size={14} />
            <span>Changes</span>
            <span
              class="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[10px] leading-none font-semibold {TONE_TINT[
                worktree.dirty ? 'warning' : 'accent'
              ]}">{worktree.dirty ? "±" : "↑"}</span
            >
          </button>
        {/if}
        {#each prs as pr (`${pr.repo}#${pr.number}`)}
          <PrButton {pr} {mobile} {act} />
        {/each}
      </div>
    </div>
    {#if services.length > 0}{@render servicesButton()}{/if}
    {@render artifactsButton()}
  </div>
{:else}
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

        {#if !mobile}
          {#if hasItems}<span class={divider} aria-hidden="true"></span>{/if}
          {@render artifactsButton()}
        {/if}
      </div>
    </div>
    {#if mobile}
      <!-- Outside the scroller so its popover is not clipped. -->
      {#if hasItems}<span class="mx-0.5 h-4 w-px shrink-0 bg-edge" aria-hidden="true"></span>{/if}
      {#if services.length > 0}{@render servicesButton()}{/if}
      <div class="shrink-0 pr-1.5">{@render artifactsButton()}</div>
    {/if}
  </div>
{/if}

<style>
  .row-scroll {
    scrollbar-width: none;
  }
  .row-scroll::-webkit-scrollbar {
    display: none;
  }
</style>
