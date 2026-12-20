<script lang="ts">
  import { diffLines } from "./agent-chat";
  import type { AgentChatToolContent } from "./types";

  /** The content a tool call or a permission request carries: text, file diffs, shell output. */
  let { content }: { content: AgentChatToolContent[] } = $props();

  /** Past this many lines a diff is cut: rendering them all would freeze the page. */
  const MAX_DIFF_LINES = 2_000;
  const linePrefix = { context: " ", added: "+", removed: "-" };
  const lineClass = {
    context: "text-muted",
    added: "bg-success/10 text-success",
    removed: "bg-danger/10 text-danger",
  };
</script>

{#each content as block, index (index)}
  {#if block.type === "diff"}
    {@const lines = diffLines(block.oldText, block.newText)}
    <div class="min-w-0 overflow-hidden rounded-lg border border-edge/60">
      <div class="truncate border-b border-edge/60 px-2.5 py-1 font-mono text-3xs text-muted" title={block.path}>
        {block.oldText === null ? "new file " : ""}{block.path}
      </div>
      <div class="max-h-88 overflow-auto py-1 font-mono text-2xs leading-[1.5]">
        {#each lines.slice(0, MAX_DIFF_LINES) as line, lineIndex (lineIndex)}
          <div class="px-2.5 break-words whitespace-pre-wrap {lineClass[line.kind]}" data-diff-line>
            {`${linePrefix[line.kind]} ${line.text}`}
          </div>
        {/each}
        {#if lines.length > MAX_DIFF_LINES}
          <div class="px-2.5 pt-1 text-muted">{lines.length - MAX_DIFF_LINES} more lines not shown</div>
        {/if}
      </div>
    </div>
  {:else if block.type === "terminal"}
    <div class="min-w-0">
      <pre class="tool-output">{block.output}</pre>
      {#if block.exitCode !== null || block.signal !== null}
        <div class="mt-0.5 font-mono text-3xs text-muted/70">
          {block.signal ? `signal ${block.signal}` : `exit ${block.exitCode}`}
        </div>
      {/if}
    </div>
  {:else}
    <pre class="tool-output">{block.text}</pre>
  {/if}
{/each}
