<script lang="ts">
  import { diffLines } from "./agent-chat";
  import type { AgentChatToolContent } from "./types";

  /** The content a tool call or a permission request carries: text, file diffs, shell output. */
  let { content }: { content: AgentChatToolContent[] } = $props();

  const linePrefix = { context: " ", added: "+", removed: "-" };
  const lineClass = {
    context: "text-primary/75",
    added: "bg-success/15 text-success",
    removed: "bg-danger/15 text-danger",
  };
</script>

{#each content as block, index (index)}
  {#if block.type === "diff"}
    <div class="min-w-0 overflow-hidden rounded border border-edge/60">
      <div class="truncate border-b border-edge/60 px-2 py-1 font-mono text-[10px] text-muted" title={block.path}>
        {block.oldText === null ? "new file " : ""}{block.path}
      </div>
      <div class="max-h-[22rem] overflow-auto py-1 font-mono text-[11px] leading-[1.45]">
        {#each diffLines(block.oldText, block.newText) as line, lineIndex (lineIndex)}
          <div class="whitespace-pre-wrap break-words px-2 {lineClass[line.kind]}">
            {`${linePrefix[line.kind]} ${line.text}`}
          </div>
        {/each}
      </div>
    </div>
  {:else if block.type === "terminal"}
    <div class="min-w-0 rounded border border-edge/60">
      <pre
        class="max-h-[18rem] overflow-auto whitespace-pre-wrap break-words px-2 py-1 font-mono text-[11px] leading-relaxed text-primary">{block.output}</pre>
      {#if block.exitCode !== null || block.signal !== null}
        <div class="border-t border-edge/60 px-2 py-1 text-[10px] uppercase tracking-[0.12em] text-muted">
          {block.signal ? `signal ${block.signal}` : `exit ${block.exitCode}`}
        </div>
      {/if}
    </div>
  {:else}
    <pre
      class="max-h-[18rem] overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-primary">{block.text}</pre>
  {/if}
{/each}
