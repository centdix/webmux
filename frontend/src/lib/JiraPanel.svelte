<script lang="ts">
  import type { JiraIssuesResponse, TrackerIssue } from "./types";
  import { fromJiraIssue } from "./issues";
  import Btn from "./Btn.svelte";
  import IssuePanel from "./IssuePanel.svelte";
  import LoadError from "./LoadError.svelte";

  let {
    projectName,
    response,
    error,
    loading,
    onretry,
    onassign,
    onselect,
    collapsed = $bindable(true),
  }: {
    /** Project the work starts in, shown in the header. The tickets come from every Jira project. */
    projectName: string;
    /** The last answer; undefined until there is one. */
    response: JiraIssuesResponse | undefined;
    /** Why the latest load failed. */
    error: string | null;
    loading: boolean;
    onretry: () => void;
    onassign: (issue: TrackerIssue) => void;
    onselect: (issue: TrackerIssue) => void;
    /** Kept by the parent so it survives the panel remounting across projects. */
    collapsed?: boolean;
  } = $props();

  let needsSetup = $derived(response?.availability === "missing_cli" || response?.availability === "unauthenticated");
  let firstLoad = $derived(!response && error === null);
  let note = $derived(error !== null ? "failed" : firstLoad ? "loading…" : needsSetup ? "setup needed" : undefined);
</script>

<!-- A project without Jira answers at once and hides the panel, so a first load only shows once it takes a while. -->
<div class={firstLoad ? "animate-step-in [animation-delay:300ms]" : ""}>
  <IssuePanel
    label="Jira"
    {projectName}
    {note}
    issues={response?.availability === "ready" ? response.issues.map(fromJiraIssue) : null}
    emptyMessage="No open Jira tickets assigned to you right now."
    {onassign}
    {onselect}
    bind:collapsed
  >
    {#snippet notice()}
      {#if error !== null}
        <LoadError title="Couldn't load your Jira tickets" {error} retrying={loading} {onretry} class="mx-2 mb-2" />
      {:else if firstLoad}
        <p class="m-0 px-4 pb-3 text-xs text-muted">Loading your Jira tickets…</p>
      {:else if needsSetup}
        <div class="flex flex-col items-start gap-2 px-4 pb-3 text-xs text-muted">
          <p class="m-0">
            {#if response?.availability === "missing_cli"}
              Install Atlassian's
              <a
                href="https://developer.atlassian.com/cloud/acli/"
                target="_blank"
                rel="noopener noreferrer"
                class="text-accent">acli</a
              >
              on the webmux server, then run
            {:else}
              The webmux server is not signed in to Jira. Run
            {/if}
            <code>acli jira auth login --web</code> as the user that runs webmux.
          </p>
          <Btn small type="button" disabled={loading} onclick={onretry}>{loading ? "Checking…" : "Check again"}</Btn>
        </div>
      {/if}
    {/snippet}
  </IssuePanel>
</div>
