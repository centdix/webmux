<script lang="ts">
  import DiffDialog from "../lib/DiffDialog.svelte";

  let { worktree }: { worktree: { id: string; branch: string } } = $props();
</script>

<DiffDialog project="myproject" worktreeId={worktree.id} branch={worktree.branch} onclose={() => {}} />
