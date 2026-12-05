<script lang="ts">
  import { AGENT_SETUP_PROMPT } from "@webmux/api-contract";
  import AddProjectForm from "./AddProjectForm.svelte";
  import Btn from "./Btn.svelte";
  import { createCopyFeedback } from "./copyFeedback.svelte";
  import type { AddProjectResponse } from "./types";

  let { onProjectAdded }: { onProjectAdded: (result: AddProjectResponse) => void } = $props();

  const feedback = createCopyFeedback<"prompt">();
</script>

<div class="min-h-screen flex items-center justify-center bg-surface text-primary p-6">
  <div class="w-full max-w-md">
    <h1 class="text-lg font-semibold mb-2">No projects yet</h1>
    <p class="text-sm text-muted mb-4">
      webmux serves every project from this one dashboard. Add a git repo below. If it has no <code class="text-primary"
        >.webmux.yaml</code
      >, webmux writes its default one, with every option documented inline.
    </p>
    <AddProjectForm onadded={onProjectAdded} />

    <div class="mt-8">
      <div class="flex items-center justify-between gap-2 mb-2">
        <h2 class="text-sm font-semibold">Want your agent to set it up? Paste this:</h2>
        <Btn small onclick={() => feedback.copy("prompt", AGENT_SETUP_PROMPT)} title="Copy prompt"
          >{feedback.isCopied("prompt") ? "Copied" : "Copy"}</Btn
        >
      </div>
      <p
        class="text-xs text-muted whitespace-pre-wrap rounded-md border border-edge p-3 font-mono"
        data-testid="agent-setup-prompt"
      >
        {AGENT_SETUP_PROMPT}
      </p>
    </div>
  </div>
</div>
