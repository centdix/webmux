<script lang="ts">
  import type { TrackerIssue } from "./types";
  import BaseDialog from "./BaseDialog.svelte";
  import Btn from "./Btn.svelte";
  import MarkdownView from "./MarkdownView.svelte";

  let {
    issue,
    onassign,
    onclose,
  }: {
    issue: TrackerIssue;
    onassign: (issue: TrackerIssue) => void;
    onclose: () => void;
  } = $props();
</script>

<BaseDialog {onclose} wide>
  <div class="flex items-center gap-2 mb-1">
    <span class="shrink-0 w-2.5 h-2.5 rounded-full" style="background: {issue.status.color};" title={issue.status.name}
    ></span>
    {#if issue.provider === "jira"}
      <span class="text-[11px] text-muted">Jira</span>
    {/if}
    <a
      href={issue.url}
      target="_blank"
      rel="noopener noreferrer"
      class="font-mono text-xs text-accent no-underline hover:underline">{issue.key}</a
    >
    <span class="text-[11px] text-muted">{issue.status.name}</span>
    {#if issue.priority}
      <span class="text-[11px] text-muted">· {issue.priority}</span>
    {/if}
  </div>

  <h2 class="text-base font-semibold mb-3">{issue.title}</h2>

  {#if !issue.description}
    <p class="text-[13px] text-muted italic mb-4">No description</p>
  {:else if issue.provider === "jira"}
    <div class="max-h-64 overflow-y-auto mb-4 break-words">
      <MarkdownView source={issue.description} />
    </div>
  {:else}
    <div class="text-[13px] text-secondary whitespace-pre-wrap max-h-64 overflow-y-auto mb-4 leading-relaxed">
      {issue.description}
    </div>
  {/if}

  {#if issue.scope.length > 0}
    <div class="flex items-center gap-3 text-[11px] text-muted mb-4">
      {#each issue.scope as part, index (index)}
        <span>{index > 0 ? "· " : ""}{part}</span>
      {/each}
      {#each issue.labels as label (label.name)}
        <span class="px-1.5 py-0.5 rounded-full text-[10px]" style="color: {label.color}; background: {label.color}20;"
          >{label.name}</span
        >
      {/each}
      {#if issue.dueDate}
        <span>Due {issue.dueDate}</span>
      {/if}
    </div>
  {/if}

  <div class="flex justify-end gap-2">
    <Btn onclick={onclose}>Close</Btn>
    <Btn variant="accent-outline" onclick={() => onassign(issue)}>Implement</Btn>
  </div>
</BaseDialog>
