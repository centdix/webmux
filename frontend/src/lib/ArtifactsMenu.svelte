<script lang="ts">
  import { untrack } from "svelte";
  import type { WorktreeArtifact } from "./types";
  import { fetchWorktreeArtifacts } from "./api";
  import { artifactDisplayPath } from "./artifacts";
  import TopBarMenu from "./TopBarMenu.svelte";

  let {
    project,
    worktreeId,
    worktreeDir,
    revision = null,
    showLabel = false,
    mobile = false,
    onselect,
  }: {
    project: string;
    worktreeId: string;
    worktreeDir: string | null;
    /** Changes when an artifact is added to this worktree, to reload the list. */
    revision?: number | null;
    /** Writes "Artifacts" next to the icon. */
    showLabel?: boolean;
    mobile?: boolean;
    onselect: (artifact: WorktreeArtifact) => void;
  } = $props();

  let open = $state(false);
  let artifacts = $state<WorktreeArtifact[]>([]);
  let worktreeKey = $derived(`${project}:${worktreeId}`);
  let latestRequest = 0;

  async function load(targetProject: string, targetWorktreeId: string): Promise<void> {
    const request = ++latestRequest;
    const list = await fetchWorktreeArtifacts(targetProject, targetWorktreeId).catch(() => null);
    if (list && request === latestRequest) artifacts = list;
  }

  // Keyed on the derived string, so a refreshed snapshot of the same worktree does not reload.
  $effect(() => {
    void worktreeKey;
    artifacts = [];
    untrack(() => void load(project, worktreeId));
  });

  $effect(() => {
    if (revision !== null) untrack(() => void load(project, worktreeId));
  });

  let badge = $derived(
    artifacts.length > 0
      ? {
          text: artifacts.length > 9 ? "9+" : String(artifacts.length),
          class: "bg-surface border border-edge text-primary",
        }
      : null,
  );
</script>

<TopBarMenu title="Artifacts" {mobile} bind:open onopen={() => void load(project, worktreeId)} {badge}>
  {#snippet icon()}
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M8 13h8" />
      <path d="M8 17h5" />
    </svg>
    {#if showLabel}<span>Artifacts</span>{/if}
  {/snippet}

  {#if artifacts.length === 0}
    <div class="px-3 py-4 text-xs text-muted text-center">
      No artifacts yet. Agents add one with <code class="font-mono">webmux artifact add &lt;path&gt;</code>.
    </div>
  {:else}
    <ul class="list-none max-h-80 overflow-y-auto">
      {#each artifacts as artifact (artifact.id)}
        <li>
          <button
            type="button"
            class="w-full px-3 py-2 text-left bg-transparent border-none text-inherit cursor-pointer hover:bg-hover flex flex-col gap-0.5 min-w-0"
            title={artifact.path}
            onclick={() => {
              open = false;
              onselect(artifact);
            }}
          >
            <span class="flex items-center gap-1.5 min-w-0">
              <span class="text-xs text-primary truncate">{artifact.title}</span>
              {#if !artifact.exists}
                <span class="shrink-0 text-[9px] px-1 rounded border border-warning/40 text-warning">missing</span>
              {/if}
            </span>
            <span class="text-[10px] text-muted font-mono truncate"
              >{artifactDisplayPath(artifact.path, worktreeDir)}</span
            >
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</TopBarMenu>
