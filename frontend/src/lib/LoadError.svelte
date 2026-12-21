<script lang="ts">
  import type { HTMLAttributes } from "svelte/elements";
  import Btn from "./Btn.svelte";

  /** A list of the sidebar that failed to load, with a way to try again. */
  let {
    title,
    error,
    retrying = false,
    onretry,
    class: extraClass = "",
    ...rest
  }: HTMLAttributes<HTMLDivElement> & {
    title: string;
    error: string;
    retrying?: boolean;
    onretry: () => void;
  } = $props();
</script>

<div
  class="flex flex-col items-start gap-2 rounded-md border border-danger/30 bg-danger/5 p-2.5 text-[11px] {extraClass}"
  {...rest}
>
  <span class="font-medium text-danger">{title}</span>
  <span class="font-mono break-all text-muted">{error}</span>
  <Btn small type="button" disabled={retrying} onclick={onretry}>{retrying ? "Retrying…" : "Retry"}</Btn>
</div>
