<script lang="ts">
  import { untrack } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import type { CiCheck, PrEntry } from "./types";
  import { projectApi, sendWorktreePrompt } from "./api";
  import { normalizeTextForPrompt } from "./promptUtils";
  import { prLabel, errorMessage } from "./utils";
  import { createCopyFeedback } from "./copyFeedback.svelte";
  import Btn from "./Btn.svelte";
  import LinkBtn from "./LinkBtn.svelte";

  const MAX_PROMPT_LOG_CHARS = 30_000;

  type JobLog = { state: "loading" } | { state: "loaded"; log: string } | { state: "error"; message: string };

  let {
    project,
    pr,
    worktreeId,
    onclose,
  }: {
    project: string;
    /** Follows the dashboard's polling, so the checks stay current. */
    pr: PrEntry;
    worktreeId: string;
    onclose: () => void;
  } = $props();

  // By job id: a re-run is a new job, so its check starts over.
  const logs = new SvelteMap<number, JobLog>();
  const sent = new SvelteSet<number>();
  let sending = $state(false);
  let sendError = $state("");
  const copied = createCopyFeedback<string>();

  let label = $derived(prLabel(pr));
  let failed = $derived(withStatus("failed"));
  let pending = $derived(withStatus("pending"));
  let passed = $derived(withStatus("success"));
  let skipped = $derived(withStatus("skipped"));
  let fixable = $derived(failed.filter((check) => logOf(check) !== null && !isSent(check)));

  function withStatus(status: CiCheck["status"]): CiCheck[] {
    return pr.ciChecks.filter((check) => check.status === status);
  }

  function logOf(check: CiCheck): string | null {
    const entry = check.jobId === null ? undefined : logs.get(check.jobId);
    return entry?.state === "loaded" ? entry.log : null;
  }

  function isSent(check: CiCheck): boolean {
    return check.jobId !== null && sent.has(check.jobId);
  }

  async function loadLog(jobId: number): Promise<void> {
    logs.set(jobId, { state: "loading" });
    try {
      const { logs: log } = await projectApi(project).fetchCiLogs({
        params: { jobId },
        query: pr.repo ? { repo: pr.repo } : {},
      });
      logs.set(jobId, { state: "loaded", log });
    } catch (err: unknown) {
      logs.set(jobId, { state: "error", message: errorMessage(err) });
    }
  }

  $effect(() => {
    const jobIds = failed.flatMap((check) => check.jobId ?? []);
    untrack(() => {
      for (const jobId of jobIds) if (!logs.has(jobId)) void loadLog(jobId);
    });
  });

  async function askToFix(checks: CiCheck[]): Promise<void> {
    sendError = "";
    sending = true;
    const maxChars = Math.floor(MAX_PROMPT_LOG_CHARS / checks.length);
    const text = checks
      .map((check) => `Check: ${check.name}\nLogs:\n${normalizeTextForPrompt(logOf(check) ?? "", maxChars)}`)
      .join("\n\n");
    try {
      await sendWorktreePrompt(project, worktreeId, {
        text,
        preamble: `Fix the failing CI ${checks.length === 1 ? "check" : "checks"}.\nPR: ${label}\n\n`,
      });
      for (const { jobId } of checks) if (jobId !== null) sent.add(jobId);
    } catch (err: unknown) {
      sendError = errorMessage(err);
    } finally {
      sending = false;
    }
  }

  /** Errors are at the end of a log. */
  function scrollToEnd(node: HTMLElement): void {
    node.scrollTop = node.scrollHeight;
  }
</script>

{#snippet statusIcon(status: CiCheck["status"])}
  {#if status === "pending"}
    <span class="spinner shrink-0 text-warning" role="img" aria-label="running"></span>
  {:else}
    <svg
      class="size-3.5 shrink-0 {status === 'failed'
        ? 'text-danger'
        : status === 'success'
          ? 'text-success'
          : 'text-muted'}"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
      role="img"
      aria-label={status === "success" ? "passed" : status}
    >
      {#if status === "failed"}
        <circle cx="8" cy="8" r="6.2" /><path d="M5.9 5.9l4.2 4.2M10.1 5.9l-4.2 4.2" />
      {:else if status === "success"}
        <path d="M3.5 8.5l3 3 6-7" />
      {:else}
        <path d="M4.5 8h7" />
      {/if}
    </svg>
  {/if}
{/snippet}

{#snippet checkRow(check: CiCheck)}
  <div class="flex min-h-9 items-center gap-2 px-3">
    {@render statusIcon(check.status)}
    <span class="min-w-0 flex-1 truncate text-[13px]" title={check.name}>{check.name}</span>
    {#if check.url}
      <a
        href={check.url}
        target="_blank"
        rel="noopener"
        class="shrink-0 text-[11px] text-muted no-underline hover:text-primary hover:underline">GitHub &nearr;</a
      >
    {/if}
  </div>
{/snippet}

{#snippet foldedChecks(status: "success" | "skipped", checks: CiCheck[], name: string)}
  {#if checks.length > 0}
    <details class="group">
      <summary
        class="flex min-h-9 cursor-pointer list-none items-center gap-2 px-3 text-[13px] text-muted hover:bg-hover [&::-webkit-details-marker]:hidden"
      >
        {@render statusIcon(status)}
        <span class="flex-1">{checks.length} {name}</span>
        <svg
          class="size-2.5 transition-transform group-open:rotate-180"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg
        >
      </summary>
      {#each checks as check (`${check.name}:${check.url}`)}
        {@render checkRow(check)}
      {/each}
    </details>
  {/if}
{/snippet}

<div class="flex h-full min-h-0 flex-col gap-3">
  <div class="flex items-center justify-between gap-3">
    <h2 class="min-w-0 truncate text-base">CI checks &mdash; {label}</h2>
    <Btn small class="shrink-0" onclick={onclose}>Close</Btn>
  </div>

  <div class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto">
    {#each failed as check (`${check.name}:${check.url}`)}
      {@const entry = check.jobId === null ? null : logs.get(check.jobId)}
      <article class="shrink-0 overflow-hidden rounded-md border border-edge bg-surface" aria-label={check.name}>
        {@render checkRow(check)}
        {#if entry?.state === "loaded"}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <pre
            use:scrollToEnd
            class="m-0 max-h-64 overflow-auto border-y border-edge px-3 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap wrap-anywhere"
            tabindex="0"
            aria-label="Log of {check.name}">{#each entry.log.split(/^##\[error\](.*)$/m) as part, i (i)}{#if i % 2 === 1}<span
              class="text-danger">{part}</span
            >{:else}{part}{/if}{/each}</pre>
          <div class="flex min-h-10 items-center justify-between gap-3 px-3">
            <LinkBtn onclick={() => copied.copy(check.name, entry.log)}
              >{copied.isCopied(check.name) ? "Copied" : "Copy log"}</LinkBtn
            >
            {#if isSent(check)}
              <span class="text-[11px] text-success">Sent to the agent</span>
            {:else}
              <Btn small disabled={sending} onclick={() => askToFix([check])}>Ask agent to fix</Btn>
            {/if}
          </div>
        {:else if entry?.state === "error"}
          <div class="flex items-start justify-between gap-3 border-t border-edge px-3 py-2">
            <span class="min-w-0 text-[12px] text-danger wrap-anywhere">{entry.message}</span>
            <LinkBtn onclick={() => check.jobId !== null && loadLog(check.jobId)}>Retry</LinkBtn>
          </div>
        {:else}
          <p class="m-0 border-t border-edge px-3 py-2 text-[12px] text-muted">
            {check.jobId === null
              ? "This check doesn't run on GitHub Actions: its log is not available here."
              : "Loading log…"}
          </p>
        {/if}
      </article>
    {/each}

    {#if pending.length + passed.length + skipped.length > 0}
      <div class="shrink-0 divide-y divide-edge overflow-hidden rounded-md border border-edge">
        {#each pending as check (`${check.name}:${check.url}`)}
          {@render checkRow(check)}
        {/each}
        {@render foldedChecks("success", passed, "passed")}
        {@render foldedChecks("skipped", skipped, "skipped")}
      </div>
    {/if}
  </div>

  {#if sendError}
    <p class="m-0 text-[12px] text-danger" role="alert">{sendError}</p>
  {/if}
  {#if fixable.length > 1}
    <div class="flex justify-end">
      <Btn small variant="cta" disabled={sending} onclick={() => askToFix(fixable)}
        >{sending ? "Asking agent…" : `Ask agent to fix all ${fixable.length}`}</Btn
      >
    </div>
  {/if}
</div>
