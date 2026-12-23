<script lang="ts">
  import ContextMenu from "./ContextMenu.svelte";
  import MenuItem from "./MenuItem.svelte";
  import IconBtn from "./IconBtn.svelte";
  import { ideLabelForUrl } from "./utils";
  import type { ProjectRepo } from "./types";

  let {
    name,
    repos,
    showShortcuts,
    onopen,
    oncreate,
    onpull,
    onremove,
  }: {
    name: string;
    /** The project's own repo first, then its linked repos. */
    repos: ProjectRepo[];
    /** Mention the keyboard shortcut (desktop). */
    showShortcuts: boolean;
    /** The menu opened: a chance to load what its items need. */
    onopen: () => void;
    oncreate: () => void;
    onpull: (repo: ProjectRepo) => void;
    onremove: () => void;
  } = $props();

  let menu = $state<{ x: number; y: number; trigger: HTMLElement } | null>(null);

  function toggle(event: MouseEvent): void {
    if (menu || !(event.currentTarget instanceof HTMLElement)) {
      menu = null;
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    menu = { x: rect.left, y: rect.bottom + 2, trigger: event.currentTarget };
    onopen();
  }

  function run(action: () => void): void {
    menu = null;
    action();
  }
</script>

<span class="flex shrink-0 items-center">
  <IconBtn
    icon="plus"
    label="New worktree in {name}"
    title={showShortcuts ? "New worktree (Cmd+K)" : undefined}
    onclick={oncreate}
  />
  <IconBtn
    icon="more"
    label="Actions for {name}"
    title="Project actions"
    aria-expanded={menu !== null}
    onclick={toggle}
  />
</span>

{#if menu}
  <ContextMenu x={menu.x} y={menu.y} label={name} trigger={menu.trigger} onclose={() => (menu = null)}>
    {#each repos.filter((repo) => repo.repo !== null) as repo (repo.repo)}
      <MenuItem onclick={() => run(() => onpull(repo))}>Pull {repo.label}</MenuItem>
    {/each}
    {#each repos as repo (repo.repo)}
      {#if repo.ideUrl}
        <MenuItem href={repo.ideUrl} onclick={() => (menu = null)}>
          {repo.repo === null ? "Open" : `Open ${repo.repo}`} in {ideLabelForUrl(repo.ideUrl)}
        </MenuItem>
      {/if}
    {/each}
    <div class="my-1 border-t border-edge"></div>
    <MenuItem danger onclick={() => run(onremove)}>Remove project</MenuItem>
  </ContextMenu>
{/if}
