<script lang="ts">
  import type { ArtifactViewerProps } from "./types";
  import ArtifactViewer from "./ArtifactViewer.svelte";
  import BaseDialog from "./BaseDialog.svelte";

  let props: ArtifactViewerProps = $props();
</script>

<BaseDialog onclose={props.onclose} maxWidth="100vw" className="artifact-dialog">
  <div class="artifact-dialog-body">
    <ArtifactViewer {...props} />
  </div>
</BaseDialog>

<style>
  :global(.artifact-dialog) {
    width: 100% !important;
    height: 100dvh;
    max-height: 100dvh;
    margin: 0;
    border-radius: 0 !important;
  }
  .artifact-dialog-body {
    height: calc(100dvh - 3rem);
  }
</style>
