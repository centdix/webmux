<script lang="ts">
  import type { Snippet } from "svelte";

  /** The layout of a pending request docked on the composer: an icon and label, the request,
   *  then its actions on the right. `aside` goes top right (the dock's counter). */
  let {
    kind,
    label,
    aside,
    children,
    actions,
  }: {
    kind: "permission" | "question";
    label: string;
    aside?: Snippet;
    children: Snippet;
    actions: Snippet;
  } = $props();
</script>

<div class="flex min-w-0 flex-col gap-3 text-xs text-primary">
  <div class="flex min-w-0 items-center gap-2">
    <svg
      aria-hidden="true"
      class="shrink-0 {kind === 'permission' ? 'text-warning' : 'text-accent'}"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      {#if kind === "permission"}
        <path d="M12 3 5 6v5c0 4.5 3 8.5 7 10 4-1.5 7-5.5 7-10V6z" />
        <path d="M12 8v4M12 16h.01" />
      {:else}
        <circle cx="12" cy="12" r="9" />
        <path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6M12 17h.01" />
      {/if}
    </svg>
    <span class="min-w-0 flex-1 truncate text-3xs uppercase tracking-[0.12em] text-muted">{label}</span>
    {@render aside?.()}
  </div>
  {@render children()}
  <div class="flex flex-wrap items-center justify-end gap-2">
    {@render actions()}
  </div>
</div>
