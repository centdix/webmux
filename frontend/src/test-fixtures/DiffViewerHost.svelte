<script lang="ts">
  import DiffViewer from "../lib/DiffViewer.svelte";

  let { worktree }: { worktree: { id: string; branch: string } } = $props();
</script>

<DiffViewer project="myproject" worktreeId={worktree.id} branch={worktree.branch} onclose={() => {}} />
