<script lang="ts">
  import type { LinearIssue, LinearIssueAvailability, TrackerIssue } from "./types";
  import { fromLinearIssue } from "./issues";
  import IssuePanel from "./IssuePanel.svelte";

  let {
    projectName,
    issues,
    availability,
    onassign,
    onselect,
    collapsed = $bindable(true),
  }: {
    /** Project whose issues these are, shown in the header. */
    projectName: string;
    issues: LinearIssue[];
    availability: LinearIssueAvailability;
    onassign: (issue: TrackerIssue) => void;
    onselect: (issue: TrackerIssue) => void;
    /** Kept by the parent so it survives the panel remounting across projects. */
    collapsed?: boolean;
  } = $props();
</script>

<IssuePanel
  label="Linear"
  {projectName}
  issues={availability === "ready" ? issues.map(fromLinearIssue) : null}
  emptyMessage="No assigned Linear issues right now."
  {onassign}
  {onselect}
  bind:collapsed
>
  {#snippet notice()}
    {#if availability === "missing_api_key"}
      <p class="m-0 px-4 pb-3 text-xs text-muted">
        Set <code>LINEAR_API_KEY</code> to show your assigned Linear issues here.
      </p>
    {:else if availability !== "ready"}
      <p class="m-0 px-4 pb-3 text-xs text-muted">Linear integration is disabled in this project.</p>
    {/if}
  {/snippet}
</IssuePanel>
