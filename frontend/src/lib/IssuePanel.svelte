<script lang="ts">
  import type { Snippet } from "svelte";
  import type { TrackerIssue } from "./types";
  import { issuePreview, matchesIssueSearch } from "./issues";
  import Btn from "./Btn.svelte";

  /** The assigned issues of one tracker, folded under a header at the bottom of the sidebar. */
  let {
    label,
    projectName,
    issues,
    emptyMessage,
    note,
    notice,
    onassign,
    onselect,
    collapsed = $bindable(true),
  }: {
    /** The tracker's name. */
    label: string;
    /** Project the work starts in, shown in the header. */
    projectName: string;
    /** null when there is no list to show; `notice` then says why. */
    issues: TrackerIssue[] | null;
    emptyMessage: string;
    /** Shown in the header instead of the count, so that a folded panel tells its state. */
    note?: string;
    notice?: Snippet;
    onassign: (issue: TrackerIssue) => void;
    onselect: (issue: TrackerIssue) => void;
    /** Kept by the parent so it survives the panel remounting across projects. */
    collapsed?: boolean;
  } = $props();

  let query = $state("");

  let filtered = $derived(
    query && issues ? issues.filter((issue) => matchesIssueSearch(issue, query)) : (issues ?? []),
  );
  let countLabel = $derived.by(() => {
    if (note) return ` (${note})`;
    if (!issues) return "";
    return ` (${filtered.length !== issues.length ? `${filtered.length}/` : ""}${issues.length})`;
  });
</script>

<div class="border-t border-edge">
  <button
    type="button"
    class="w-full flex items-center justify-between px-4 py-2 text-xs text-muted cursor-pointer bg-transparent border-none hover:bg-hover"
    onclick={() => (collapsed = !collapsed)}
  >
    <span class="min-w-0 truncate">
      <span class="font-semibold">{label}{countLabel}</span>
      <span class="opacity-80"> · {projectName}</span>
    </span>
    <span class="text-[10px]">{collapsed ? "▸" : "▾"}</span>
  </button>

  {#if !collapsed}
    {@render notice?.()}
    {#if issues?.length === 0}
      <p class="m-0 px-4 pb-3 text-xs text-muted">{emptyMessage}</p>
    {:else if issues}
      <div class="px-2 pb-1">
        <input
          type="text"
          placeholder="Search issues…"
          class="w-full px-2 py-1 text-xs rounded border border-edge bg-surface text-primary placeholder:text-muted outline-none focus:border-accent"
          bind:value={query}
        />
      </div>
      <ul class="list-none overflow-y-auto max-h-[var(--issue-list-max-height,16rem)] px-2 pb-2">
        {#each filtered as issue (`${issue.provider}:${issue.key}`)}
          {@const preview = issuePreview(issue)}
          <!-- svelte-ignore a11y_no_noninteractive_element_to_interactive_role -->
          <li
            class="mb-1 p-2 rounded-md border border-transparent hover:bg-hover text-[12px] cursor-pointer"
            onclick={() => onselect(issue)}
            onkeydown={(e: KeyboardEvent) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onselect(issue);
              }
            }}
            role="button"
            tabindex="0"
          >
            <div class="flex items-center gap-1.5 mb-0.5">
              <span
                class="shrink-0 w-2 h-2 rounded-full"
                style="background: {issue.status.color};"
                title={issue.status.name}
              ></span>
              <a
                href={issue.url}
                target="_blank"
                rel="noopener noreferrer"
                class="font-mono text-[11px] text-accent no-underline hover:underline"
                onclick={(e: MouseEvent) => e.stopPropagation()}
                onkeydown={(e: KeyboardEvent) => e.stopPropagation()}>{issue.key}</a
              >
              {#if issue.priority}
                <span class="text-[10px] text-muted">{issue.priority}</span>
              {/if}
            </div>
            <p class="truncate text-primary mb-1 m-0">{issue.title}</p>
            {#if preview}
              <p class="text-[10px] text-muted truncate m-0 mb-1">{preview}</p>
            {/if}
            <div class="flex items-center justify-between gap-2">
              <span class="text-[10px] text-muted truncate">
                {issue.scope.length > 0 ? issue.scope.join("· ") : issue.status.name}
              </span>
              <span
                onclick={(e: MouseEvent) => e.stopPropagation()}
                onkeydown={(e: KeyboardEvent) => {
                  if (e.key === "Enter" || e.key === " ") e.stopPropagation();
                }}
                role="none"
              >
                <Btn small variant="accent-outline" onclick={() => onassign(issue)}>Implement</Btn>
              </span>
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>
