<script lang="ts">
  import type { Snippet } from "svelte";
  import BaseDialog from "./BaseDialog.svelte";

  /** The full-screen dialog that stands in for the side panel on mobile. */
  let { onclose, children }: { onclose: () => void; children: Snippet } = $props();
</script>

<BaseDialog {onclose} maxWidth="100vw" className="viewer-dialog">
  <div class="viewer-dialog-body">
    {@render children()}
  </div>
</BaseDialog>

<style>
  :global(.viewer-dialog) {
    width: 100% !important;
    height: 100dvh;
    max-height: 100dvh;
    margin: 0;
    border-radius: 0 !important;
  }
  .viewer-dialog-body {
    height: calc(100dvh - 3rem);
  }
</style>
