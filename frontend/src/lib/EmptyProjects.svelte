<script lang="ts">
  import AddProjectForm from "./AddProjectForm.svelte";
  import type { AddProjectResponse } from "./types";

  let { onProjectAdded }: { onProjectAdded: (result: AddProjectResponse) => void } = $props();
</script>

<div class="min-h-screen flex items-center justify-center bg-surface text-primary p-6">
  <div class="w-full max-w-md">
    <h1 class="text-lg font-semibold mb-2">No projects yet</h1>
    <p class="text-sm text-muted mb-4">
      webmux serves every project from this one dashboard. Add a git repo below.
      If it has no <code class="text-primary">.webmux.yaml</code>, webmux writes
      its default one, with every option documented inline.
    </p>
    <AddProjectForm onadded={onProjectAdded} />
  </div>
</div>
