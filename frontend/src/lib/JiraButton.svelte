<script lang="ts">
  import type { LinkedJiraIssue } from "./types";
  import { JIRA_STATUS_COLORS } from "./issues";
  import { topBarBtnClass } from "./TopBarButton.svelte";

  /** Opens the worktree's Jira ticket. It shows no status when the server does not know it. */
  let { issue, mobile = false }: { issue: LinkedJiraIssue; mobile?: boolean } = $props();
</script>

<a
  href={issue.url}
  target="_blank"
  rel="noopener noreferrer"
  class={topBarBtnClass(mobile, true)}
  title="Open {issue.key} in Jira"
>
  Jira <span class="text-primary">{issue.key}</span>
  {#if issue.status}
    <span class="h-[7px] w-[7px] rounded-full" style="background: {JIRA_STATUS_COLORS[issue.status.category]};"></span>
    <span class="text-[11px]">{issue.status.name}</span>
  {/if}
</a>
