<script lang="ts">
  import type {
    AgentId,
    AgentSummary,
    AvailableBranch,
    CreateWorktreeRequest,
    ProfileConfig,
    TrackerIssue,
    WorktreeCreateMode,
  } from "./types";
  import BaseDialog from "./BaseDialog.svelte";
  import BranchSelector from "./BranchSelector.svelte";
  import Btn from "./Btn.svelte";
  import StartupEnvFields from "./StartupEnvFields.svelte";
  import Toggle from "./Toggle.svelte";

  let {
    profiles = [],
    agents = [],
    defaultProfileName = "",
    defaultAgentId,
    autoNameEnabled = false,
    issue = null,
    projectName = "",
    availableBranches = [],
    availableBranchesLoading = false,
    availableBranchesError = null,
    baseBranches = [],
    baseBranchesLoading = false,
    baseBranchesError = null,
    lockedBaseBranch = null,
    includeRemoteBranches = $bindable(false),
    startupEnvs = {},
    oncreate,
    oncancel,
  }: {
    profiles: ProfileConfig[];
    agents?: AgentSummary[];
    defaultProfileName?: string;
    defaultAgentId: AgentId;
    autoNameEnabled?: boolean;
    /** Implementing this issue: the server adds its title/description to the prompt and resolves the branch. */
    issue?: TrackerIssue | null;
    /** The project the work starts in, whichever one the dashboard shows. */
    projectName?: string;
    availableBranches?: AvailableBranch[];
    availableBranchesLoading?: boolean;
    availableBranchesError?: string | null;
    baseBranches?: AvailableBranch[];
    baseBranchesLoading?: boolean;
    baseBranchesError?: string | null;
    lockedBaseBranch?: string | null;
    includeRemoteBranches: boolean;
    startupEnvs?: Record<string, string | boolean>;
    oncreate: (request: CreateWorktreeRequest, projectDefaultAgent?: AgentId) => void;
    oncancel: () => void;
  } = $props();

  const STORAGE_KEY = "wt-default-profile";
  const ENV_STORAGE_KEY = "wt-default-envs";
  const savedProfile = localStorage.getItem(STORAGE_KEY);
  const savedEnvs = localStorage.getItem(ENV_STORAGE_KEY);

  function loadSavedEnvs(): Record<string, string | boolean> {
    if (!savedEnvs) return { ...startupEnvs };
    try {
      const parsed = JSON.parse(savedEnvs) as Record<string, string | boolean>;
      const filtered = Object.fromEntries(Object.entries(parsed).filter(([key]) => key in startupEnvs));
      return { ...startupEnvs, ...filtered };
    } catch {
      return { ...startupEnvs };
    }
  }

  function focus(node: HTMLElement) {
    node.focus();
  }

  let availableAgentOptions = $derived(agents);
  let fallbackProfile = $derived(defaultProfileName || profiles[0]?.name || "default");
  let mode = $state<WorktreeCreateMode>("new");
  let newBranchName = $state("");
  let prompt = $state("");
  let selectedExistingBranch = $state("");
  // svelte-ignore state_referenced_locally
  let selectedBaseBranch = $state(lockedBaseBranch ?? "");
  let multiAgentMode = $state(false);
  let chosenAgentIds = $state<AgentId[]>([]);
  let validChosenAgentIds = $derived(chosenAgentIds.filter((id) => agents.some((agent) => agent.id === id)));
  let selectedAgentIds = $derived(validChosenAgentIds.length > 0 ? validChosenAgentIds : [defaultAgentId]);
  let profile = $state(savedProfile ?? "");
  let rememberProfileAndEnv = $state(savedProfile != null || savedEnvs != null);
  let setAgentAsDefault = $state(false);
  // svelte-ignore state_referenced_locally
  let envValues = $state<Record<string, string | boolean>>(loadSavedEnvs());

  let selectedAgents = $derived(availableAgentOptions.filter((agent) => selectedAgentIds.includes(agent.id)));
  let creatingMultipleAgents = $derived(multiAgentMode && selectedAgentIds.length > 1);
  let branchPreview = $derived(
    mode === "new" && creatingMultipleAgents && newBranchName.trim().length > 0
      ? selectedAgentIds.map((agentId) => `${agentId}-${newBranchName.trim()}`)
      : [],
  );
  let canSubmit = $derived(agents.length > 0 && (mode === "new" || selectedExistingBranch.length > 0));

  $effect(() => {
    if (!profiles.some((p) => p.name === profile)) {
      profile = fallbackProfile;
    }
  });

  $effect(() => {
    if (creatingMultipleAgents && mode === "existing") {
      mode = "new";
      selectedExistingBranch = "";
    }
  });

  function setMultiAgentMode(enabled: boolean): void {
    multiAgentMode = enabled;
    if (!enabled) {
      chosenAgentIds = validChosenAgentIds.slice(0, 1);
    }
  }

  function toggleAgent(agentId: AgentId): void {
    if (!multiAgentMode) {
      chosenAgentIds = [agentId];
      return;
    }

    if (selectedAgentIds.includes(agentId)) {
      if (selectedAgentIds.length === 1) return;
      chosenAgentIds = selectedAgentIds.filter((id) => id !== agentId);
      return;
    }

    chosenAgentIds = [...selectedAgentIds, agentId];
  }

  function selectExistingBranch(name: string): void {
    selectedExistingBranch = name;
  }

  function openExistingBranchSelector(): void {
    mode = "existing";
    if (!selectedExistingBranch && issue?.branchName) {
      selectedExistingBranch = issue.branchName;
    }
  }

  function switchToNewBranchMode(): void {
    mode = "new";
  }
</script>

<BaseDialog onclose={oncancel} className="md:max-w-[440px]">
  <form
    onsubmit={(e) => {
      e.preventDefault();
      if (!canSubmit) return;
      if (rememberProfileAndEnv) {
        localStorage.setItem(STORAGE_KEY, profile);
        localStorage.setItem(ENV_STORAGE_KEY, JSON.stringify(envValues));
      } else {
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem(ENV_STORAGE_KEY);
      }
      const filteredEnvs: Record<string, string> = {};
      for (const [k, v] of Object.entries(envValues)) {
        if (typeof v === "boolean") {
          if (v) filteredEnvs[k] = "true";
        } else if (v) {
          filteredEnvs[k] = v;
        }
      }
      const trimmedPrompt = prompt.trim();
      const branchName = mode === "existing" ? selectedExistingBranch : newBranchName.trim();
      // Untouched issue defaults: the server picks the linked PR's branch (existing) or the issue's branch (new).
      const serverResolvesTarget =
        issue !== null && mode === "new" && !branchName && !selectedBaseBranch && !creatingMultipleAgents;
      const projectDefaultAgent = setAgentAsDefault && selectedAgentIds.length === 1 ? selectedAgentIds[0] : undefined;
      const request: CreateWorktreeRequest = {
        ...(serverResolvesTarget ? {} : { mode }),
        ...(branchName ? { branch: branchName } : {}),
        ...(mode === "new" && selectedBaseBranch ? { baseBranch: selectedBaseBranch } : {}),
        profile,
        ...(validChosenAgentIds.length > 0 || projectDefaultAgent !== undefined
          ? { agents: [...selectedAgentIds] }
          : {}),
        ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
        ...(Object.keys(filteredEnvs).length > 0 ? { envOverrides: filteredEnvs } : {}),
      };
      oncreate(request, projectDefaultAgent);
    }}
  >
    <h2 class="text-base mb-4">{lockedBaseBranch !== null ? "New Sub-Worktree" : "New Worktree"}</h2>
    {#if issue?.provider === "jira"}
      <div class="mb-4 text-xs text-muted">
        <p class="truncate">
          Jira <span class="font-mono text-accent">{issue.key}</span>
          <span class="text-primary">{issue.title}</span>
        </p>
        <p class="mt-1 truncate">Starts in <span class="font-semibold text-primary">{projectName}</span></p>
      </div>
    {/if}
    <div class="mb-4">
      <label class="block text-xs text-muted mb-1.5" for="wt-prompt"
        >Prompt <span class="opacity-60">(optional)</span></label
      >
      <textarea
        id="wt-prompt"
        rows="4"
        use:focus
        class="w-full px-2.5 py-1.5 rounded-md border border-edge bg-surface text-primary text-[13px] placeholder:text-muted/50 outline-none focus:border-accent resize-y"
        placeholder={issue
          ? "Extra instructions; the issue title and description are included automatically"
          : "Describe the task for the agent..."}
        bind:value={prompt}
        onkeydown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            e.currentTarget.form?.requestSubmit();
          }
        }}></textarea>
    </div>
    <div class="mb-4">
      {#if mode === "new"}
        <label class="block text-xs text-muted mb-1.5" for="wt-name"
          >Branch name <span class="opacity-60">(optional)</span></label
        >
        <input
          id="wt-name"
          type="text"
          class="w-full px-2.5 py-1.5 rounded-md border border-edge bg-surface text-primary text-[13px] placeholder:text-muted/50 outline-none focus:border-accent"
          placeholder={issue?.branchName ||
            (autoNameEnabled ? "generated from prompt if empty" : "auto-generated if empty")}
          bind:value={newBranchName}
        />
        {#if issue && !creatingMultipleAgents}
          <p class="mt-2 text-[11px] text-muted">
            {issue.provider === "linear"
              ? "Leave empty to use the issue's linked PR branch, else the one shown."
              : "Leave empty to use the branch shown."}
          </p>
        {/if}
        {#if creatingMultipleAgents}
          <div class="mt-2 text-[11px] text-muted">
            <p>A separate prefixed branch will be created for each selected agent.</p>
            {#if branchPreview.length > 0}
              <ul class="mt-1 space-y-0.5 font-mono text-[11px] text-primary/80">
                {#each branchPreview as branch}
                  <li>{branch}</li>
                {/each}
              </ul>
            {/if}
          </div>
        {:else}
          <button
            type="button"
            class="mt-2 text-[11px] text-accent hover:underline"
            onclick={openExistingBranchSelector}
          >
            Use existing branch
          </button>
        {/if}
      {:else}
        <BranchSelector
          label="Existing branch"
          selected={selectedExistingBranch}
          branches={availableBranches}
          loading={availableBranchesLoading}
          error={availableBranchesError}
          placeholder="Select a branch"
          initialOpen={true}
          inlineToggleLabel="include remote"
          inlineToggleAriaLabel="Include remote branches"
          inlineToggleChecked={includeRemoteBranches}
          oninlinetoggle={() => (includeRemoteBranches = !includeRemoteBranches)}
          onselect={selectExistingBranch}
        />
        <button type="button" class="mt-2 text-[11px] text-accent hover:underline" onclick={switchToNewBranchMode}>
          Create new branch instead
        </button>
        <p class="mt-2 text-[11px] text-muted">Removing this worktree will also delete the branch.</p>
      {/if}
    </div>
    {#if mode === "new"}
      <div class="mb-4">
        <BranchSelector
          label="Base branch"
          selected={selectedBaseBranch}
          branches={baseBranches}
          loading={baseBranchesLoading}
          error={baseBranchesError}
          placeholder="Project main branch (default)"
          disabled={lockedBaseBranch !== null}
          onselect={(branch) => (selectedBaseBranch = branch)}
        />
        {#if lockedBaseBranch !== null}
          <p class="mt-2 text-[11px] text-muted">
            Creating a sub-worktree based on <span class="font-mono">{lockedBaseBranch}</span>.
          </p>
        {:else if selectedBaseBranch}
          <button
            type="button"
            class="mt-2 text-[11px] text-accent hover:underline"
            onclick={() => (selectedBaseBranch = "")}
          >
            Use project default branch instead
          </button>
        {/if}
      </div>
    {/if}
    <StartupEnvFields {startupEnvs} bind:envValues />
    <div class="mb-4">
      <div class="mb-2 flex items-center justify-between gap-2">
        <span class="text-xs text-muted"
          >{multiAgentMode ? `Agents (${selectedAgentIds.length} selected)` : "Agent"}</span
        >
        <label class="flex items-center gap-2 text-[11px] text-muted cursor-pointer">
          <span>Multiple selection</span>
          <Toggle
            size="sm"
            checked={multiAgentMode}
            ontoggle={setMultiAgentMode}
            aria-label="Enable multiple agent selection"
          />
        </label>
      </div>
      {#if creatingMultipleAgents}
        <p class="mb-2 text-[11px] text-muted">Creates one worktree per agent.</p>
      {/if}
      {#if availableAgentOptions.length === 0}
        <p class="rounded-lg border border-edge bg-surface px-3 py-2 text-[12px] text-muted">No agents available.</p>
      {:else}
        <div class="grid gap-2 sm:grid-cols-2">
          {#each availableAgentOptions as agentOption}
            <label
              class="flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer text-[13px] transition-colors
                {selectedAgentIds.includes(agentOption.id)
                ? 'border-accent bg-accent/10'
                : 'border-edge hover:bg-hover'}"
            >
              <input
                type={multiAgentMode ? "checkbox" : "radio"}
                name={multiAgentMode ? undefined : "agent"}
                checked={selectedAgentIds.includes(agentOption.id)}
                onchange={() => toggleAgent(agentOption.id)}
                class="mt-0.5 accent-[var(--accent)]"
              />
              <span class="min-w-0 flex-1 truncate text-primary">{agentOption.label}</span>
            </label>
          {/each}
        </div>
        {#if selectedAgentIds.length === 1}
          <label class="flex items-center gap-2 mt-2 text-[13px] text-muted cursor-pointer">
            <input type="checkbox" bind:checked={setAgentAsDefault} class="accent-[var(--accent)]" />
            Set as project default
          </label>
        {/if}
      {/if}
    </div>
    {#if profiles.length > 1}
      <div class="flex flex-col gap-2 mb-6">
        {#each profiles as p}
          <label
            class="flex items-center gap-2.5 p-2.5 rounded-lg border cursor-pointer text-[13px] transition-colors
              {profile === p.name ? 'border-accent bg-accent/10' : 'border-edge hover:bg-hover'}"
          >
            <input
              type="radio"
              name="profile"
              value={p.name}
              checked={profile === p.name}
              onchange={() => (profile = p.name)}
              class="accent-[var(--accent)]"
            />
            {p.name}
          </label>
        {/each}
      </div>
    {/if}
    <label class="flex items-center gap-2 mb-4 text-[13px] text-muted cursor-pointer">
      <input type="checkbox" bind:checked={rememberProfileAndEnv} class="accent-[var(--accent)]" />
      Remember profile and environment
    </label>
    <div class="flex justify-end gap-2">
      <Btn type="button" onclick={oncancel}>Cancel</Btn>
      <Btn type="submit" variant="cta" disabled={!canSubmit}>Create</Btn>
    </div>
  </form>
</BaseDialog>
