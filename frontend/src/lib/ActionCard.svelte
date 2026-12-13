<script lang="ts">
  import type { Snippet } from "svelte";

  /** The frame of a chat card that asks the user something: a question, a permission, a plan
   *  approval, an interrupted turn. `status` replaces the actions once the card is settled. */
  let {
    label,
    tone = "accent",
    status = null,
    children,
    actions,
  }: {
    label: string;
    tone?: "accent" | "warning" | "muted";
    status?: string | null;
    children?: Snippet;
    actions?: Snippet;
  } = $props();

  const borders = { accent: "border-accent/40", warning: "border-warning/40", muted: "border-edge/70" };
</script>

<div class="self-start w-full max-w-[94%] min-w-0 rounded-md border {borders[tone]} bg-topbar/40 text-xs text-primary">
  <div
    class="flex items-center justify-between gap-2 border-b border-edge/60 px-3 py-2 text-[10px] uppercase tracking-[0.12em] text-muted"
  >
    <span class="min-w-0 truncate">{label}</span>
    {#if status}
      <span class="shrink-0 normal-case tracking-normal">{status}</span>
    {/if}
  </div>

  {#if children}
    <div class="flex flex-col gap-4 px-3 py-3">
      {@render children()}
    </div>
  {/if}

  {#if actions && !status}
    <div class="flex flex-wrap justify-end gap-2 border-t border-edge/60 px-3 py-2">
      {@render actions()}
    </div>
  {/if}
</div>
