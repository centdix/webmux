<script lang="ts">
  import { BuiltInAgentIdSchema } from "@webmux/api-contract";
  import type {
    AgentChatConfigSelectOption,
    AgentId,
    AgentSummary,
    AvailableBranch,
    BuiltInAgentId,
    CreateWorktreeRequest,
    ProfileConfig,
    TrackerIssue,
    WorktreeCreateMode,
  } from "./types";
  import BaseDialog from "./BaseDialog.svelte";
  import BranchMenu from "./BranchMenu.svelte";
  import Btn from "./Btn.svelte";
  import ChipButton from "./ChipButton.svelte";
  import ContextMenu from "./ContextMenu.svelte";
  import MenuChoice from "./MenuChoice.svelte";
  import MenuItem from "./MenuItem.svelte";
  import ModelMenu from "./ModelMenu.svelte";
  import StartupEnvFields from "./StartupEnvFields.svelte";
  import { agentBranches, creationSummary, joinNames } from "./create-worktree";

  let {
    profiles = [],
    agents = [],
    defaultProfileName = "",
    defaultAgentId,
    autoNameEnabled = false,
    issue = null,
    availableBranches = [],
    availableBranchesLoading = false,
    availableBranchesError = null,
    baseBranches = [],
    baseBranchesLoading = false,
    baseBranchesError = null,
    mainBranch,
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
    availableBranches?: AvailableBranch[];
    availableBranchesLoading?: boolean;
    availableBranchesError?: string | null;
    baseBranches?: AvailableBranch[];
    baseBranchesLoading?: boolean;
    baseBranchesError?: string | null;
    /** What a new branch starts from unless another base is picked. */
    mainBranch: string;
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

  type MenuId = "agent" | `model:${BuiltInAgentId}` | "profile" | "env" | "base" | "branch";

  const MENU_GAP_PX = 6;

  let fallbackProfile = $derived(defaultProfileName || profiles[0]?.name || "default");
  let mode = $state<WorktreeCreateMode>("new");
  let newBranchName = $state("");
  let prompt = $state("");
  let selectedExistingBranch = $state("");
  // svelte-ignore state_referenced_locally
  let selectedBaseBranch = $state(lockedBaseBranch ?? "");
  let chosenAgentIds = $state<AgentId[]>([]);
  let validChosenAgentIds = $derived(chosenAgentIds.filter((id) => agents.some((agent) => agent.id === id)));
  let selectedAgentIds = $derived(validChosenAgentIds.length > 0 ? validChosenAgentIds : [defaultAgentId]);
  /** The models picked, by agent; an agent without one starts on its default. */
  let chosenModels = $state<Partial<Record<BuiltInAgentId, AgentChatConfigSelectOption>>>({});
  /** The selected agents webmux can launch on a given model: not the custom ones. */
  let modelAgentIds = $derived(
    selectedAgentIds.flatMap((id) => {
      const parsed = BuiltInAgentIdSchema.safeParse(id);
      return parsed.success ? [parsed.data] : [];
    }),
  );
  let profile = $state(savedProfile ?? "");
  let rememberProfileAndEnv = $state(savedProfile != null || savedEnvs != null);
  let setAgentAsDefault = $state(false);
  // svelte-ignore state_referenced_locally
  let envValues = $state<Record<string, string | boolean>>(loadSavedEnvs());
  let menu = $state<{ id: MenuId; x: number; y: number; trigger: HTMLElement } | null>(null);

  let modelMenuAgentId = $derived(modelAgentIds.find((id) => menu?.id === `model:${id}`));
  let creatingMultipleAgents = $derived(selectedAgentIds.length > 1);
  let agentLabels = $derived(selectedAgentIds.map(agentLabel));
  let baseBranch = $derived(selectedBaseBranch || mainBranch);
  let baseBranchChoices = $derived([
    { name: mainBranch },
    ...baseBranches.filter((branch) => branch.name !== mainBranch),
  ]);
  /** Empty while the server is left to generate a name. */
  let branchName = $derived(mode === "existing" ? selectedExistingBranch : newBranchName || issue?.branchName || "");
  /** Untouched issue defaults: the server picks the linked PR's branch (existing) or the issue's branch (new). */
  let serverResolvesTarget = $derived(
    issue !== null && mode === "new" && !newBranchName && !selectedBaseBranch && !creatingMultipleAgents,
  );
  let changedEnvCount = $derived(Object.keys(startupEnvs).filter((key) => envValues[key] !== startupEnvs[key]).length);
  let canSetDefaultAgent = $derived(!creatingMultipleAgents && selectedAgentIds[0] !== defaultAgentId);
  let summary = $derived(
    creationSummary({ existing: mode === "existing", branch: branchName, baseBranch, agentLabels }),
  );
  let canSubmit = $derived(agents.length > 0);

  $effect(() => {
    if (!profiles.some((p) => p.name === profile)) {
      profile = fallbackProfile;
    }
  });

  function agentLabel(agentId: AgentId): string {
    return agents.find((agent) => agent.id === agentId)?.label ?? agentId;
  }

  function toggleMenu(event: MouseEvent & { currentTarget: HTMLButtonElement }, id: MenuId): void {
    const trigger = event.currentTarget;
    if (menu?.id === id) {
      menu = null;
      return;
    }
    const rect = trigger.getBoundingClientRect();
    menu = { id, x: rect.left, y: rect.bottom + MENU_GAP_PX, trigger };
  }

  function closeMenu(): void {
    menu = null;
  }

  function chooseAgents(agentIds: AgentId[]): void {
    chosenAgentIds = agentIds;
    setAgentAsDefault = false;
  }

  function nameNewBranch(name: string): void {
    mode = "new";
    newBranchName = name;
    closeMenu();
  }

  function selectExistingBranch(name: string): void {
    mode = "existing";
    selectedExistingBranch = name;
    closeMenu();
  }

  function submit(): void {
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
    const models = Object.fromEntries(
      modelAgentIds.flatMap((id) => {
        const model = chosenModels[id];
        return model ? [[id, model.value]] : [];
      }),
    );
    const trimmedPrompt = prompt.trim();
    const requestedBranch = mode === "existing" ? selectedExistingBranch : newBranchName;
    const projectDefaultAgent = canSetDefaultAgent && setAgentAsDefault ? selectedAgentIds[0] : undefined;
    const request: CreateWorktreeRequest = {
      ...(serverResolvesTarget ? {} : { mode }),
      ...(requestedBranch ? { branch: requestedBranch } : {}),
      ...(mode === "new" && selectedBaseBranch ? { baseBranch: selectedBaseBranch } : {}),
      profile,
      ...(validChosenAgentIds.length > 0 ? { agents: [...selectedAgentIds] } : {}),
      ...(Object.keys(models).length > 0 ? { models } : {}),
      ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
      ...(Object.keys(filteredEnvs).length > 0 ? { envOverrides: filteredEnvs } : {}),
    };
    oncreate(request, projectDefaultAgent);
  }
</script>

<BaseDialog onclose={oncancel} maxWidth="640px">
  <form
    onsubmit={(e) => {
      e.preventDefault();
      submit();
    }}
  >
    <h2 class="mb-3 text-base">{lockedBaseBranch !== null ? "New Sub-Worktree" : "New Worktree"}</h2>

    <div class="rounded-lg border border-edge bg-surface transition-colors focus-within:border-accent">
      {#if issue}
        <p class="flex gap-2 border-b border-edge px-3.5 py-2.5 text-[13px]">
          <span class="shrink-0 font-mono text-xs leading-5 text-accent">{issue.key}</span>
          <span class="truncate">{issue.title}</span>
        </p>
      {/if}
      <textarea
        rows="3"
        use:focus
        aria-label="Prompt"
        class="block w-full resize-y bg-transparent px-3.5 py-3 text-sm text-primary placeholder:text-muted/70 outline-none"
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
      <div class="flex flex-wrap gap-1 px-1.5 pb-1.5">
        {#if agents.length === 0}
          <p class="px-2 text-xs leading-7 text-muted">No agents available.</p>
        {:else}
          <ChipButton
            popup="menu"
            open={menu?.id === "agent"}
            aria-label="Agent: {joinNames(agentLabels)}"
            onclick={(event) => toggleMenu(event, "agent")}
          >
            <span class="max-w-60 truncate">{joinNames(agentLabels)}</span>
          </ChipButton>
          {#each modelAgentIds as agentId (agentId)}
            <ChipButton
              popup="menu"
              open={menu?.id === `model:${agentId}`}
              onclick={(event) => toggleMenu(event, `model:${agentId}`)}
            >
              <span class="text-muted">{creatingMultipleAgents ? `${agentLabel(agentId)} model` : "Model"}</span>
              <span class="max-w-40 truncate">{chosenModels[agentId]?.name ?? "Default"}</span>
            </ChipButton>
          {/each}
        {/if}
        {#if profiles.length > 1}
          <ChipButton popup="menu" open={menu?.id === "profile"} onclick={(event) => toggleMenu(event, "profile")}>
            <span class="text-muted">Profile</span>
            <span class="max-w-40 truncate">{profile}</span>
          </ChipButton>
        {/if}
        {#if Object.keys(startupEnvs).length > 0}
          <ChipButton popup="dialog" open={menu?.id === "env"} onclick={(event) => toggleMenu(event, "env")}>
            <span class="text-muted">Environment</span>
            {changedEnvCount > 0 ? `${changedEnvCount} changed` : "defaults"}
          </ChipButton>
        {/if}
      </div>
    </div>

    <div class="mt-2 flex flex-wrap items-center gap-x-1 text-muted">
      <svg
        aria-hidden="true"
        class="ml-1 shrink-0"
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
      >
        <circle cx="4.5" cy="3.5" r="1.75" />
        <circle cx="4.5" cy="12.5" r="1.75" />
        <circle cx="11.5" cy="5" r="1.75" />
        <path d="M4.5 5.25v5.5M11.5 6.75c0 2.5-3 2.25-5.5 4" />
      </svg>
      {#if mode === "new"}
        <ChipButton
          popup="dialog"
          open={menu?.id === "base"}
          chevron={lockedBaseBranch === null}
          disabled={lockedBaseBranch !== null}
          aria-label="Base branch: {baseBranch}"
          onclick={(event) => toggleMenu(event, "base")}
        >
          <span class="max-w-[min(14rem,60vw)] truncate font-mono">{baseBranch}</span>
        </ChipButton>
        <svg
          aria-hidden="true"
          class="shrink-0"
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"><path d="M3 8h10M9 4l4 4-4 4" /></svg
        >
      {/if}
      <ChipButton
        popup="dialog"
        open={menu?.id === "branch"}
        title={branchName || undefined}
        onclick={(event) => toggleMenu(event, "branch")}
      >
        <span class="sr-only">Branch:</span>
        <span class="max-w-[min(18rem,60vw)] truncate {branchName ? 'font-mono' : ''}">
          {branchName || (autoNameEnabled ? "new branch, named from the prompt" : "new branch, name generated")}
        </span>
      </ChipButton>
      {#if mode === "existing"}
        <p class="text-2xs">Existing branch. Removing this worktree will also delete it.</p>
      {:else if serverResolvesTarget && issue?.provider === "linear"}
        <p class="text-2xs">or the branch of its linked PR</p>
      {/if}
    </div>
    {#if creatingMultipleAgents && branchName}
      <ul class="mt-1 ml-8 space-y-0.5 font-mono text-2xs text-muted">
        {#each agentBranches(selectedAgentIds, branchName) as branch (branch)}
          <li class="truncate">{branch}</li>
        {/each}
      </ul>
    {/if}
    {#if canSetDefaultAgent}
      <label class="mt-2 ml-1 flex cursor-pointer items-center gap-2 text-xs text-muted">
        <input type="checkbox" bind:checked={setAgentAsDefault} class="accent-accent" />
        Make {agentLabels[0]} the default for this project
      </label>
    {/if}

    <div class="mt-5 flex flex-wrap items-center justify-end gap-x-4 gap-y-3">
      <p class="min-w-48 flex-1 text-xs break-words text-muted" aria-live="polite">{summary}</p>
      <div class="flex gap-2">
        <Btn type="button" onclick={oncancel}>Cancel</Btn>
        <Btn type="submit" variant="cta" disabled={!canSubmit} title="Create (Enter)">
          {creatingMultipleAgents ? `Create ${selectedAgentIds.length} worktrees` : "Create worktree"}
        </Btn>
      </div>
    </div>
  </form>

  <!-- Outside the form, so Enter in a menu's field does not create the worktree. -->
  {#if menu?.id === "agent"}
    <ContextMenu x={menu.x} y={menu.y} label="Agent" trigger={menu.trigger} onclose={closeMenu}>
      {#each agents as agent (agent.id)}
        {@const selected = selectedAgentIds.includes(agent.id)}
        <div class="flex items-center">
          <div class="min-w-0 flex-1">
            <MenuChoice
              multiple
              checked={selected}
              onclick={() => {
                chooseAgents([agent.id]);
                closeMenu();
              }}>{agent.label}</MenuChoice
            >
          </div>
          {#if !selected || creatingMultipleAgents}
            <div class="shrink-0">
              <MenuItem
                disabled={mode === "existing"}
                onclick={() =>
                  chooseAgents(
                    selected ? selectedAgentIds.filter((id) => id !== agent.id) : [...selectedAgentIds, agent.id],
                  )}
              >
                <span class="text-accent"
                  >{selected ? "Remove" : "Also run"}<span class="sr-only"> {agent.label}</span></span
                >
              </MenuItem>
            </div>
          {/if}
        </div>
      {/each}
      <p class="mt-1 border-t border-edge px-2 pt-2 pb-1 text-2xs text-muted" role="presentation">
        {mode === "existing"
          ? "An existing branch takes a single agent."
          : "“Also run” gives each agent its own worktree on the same task."}
      </p>
    </ContextMenu>
  {:else if menu && modelMenuAgentId}
    {@const agentId = modelMenuAgentId}
    <ModelMenu
      x={menu.x}
      y={menu.y}
      trigger={menu.trigger}
      {agentId}
      agentLabel={agentLabel(agentId)}
      selected={chosenModels[agentId]?.value ?? null}
      onselect={(model) => {
        chosenModels[agentId] = model ?? undefined;
        closeMenu();
      }}
      onclose={closeMenu}
    />
  {:else if menu?.id === "profile"}
    <ContextMenu x={menu.x} y={menu.y} label="Profile" trigger={menu.trigger} onclose={closeMenu}>
      {#each profiles as p (p.name)}
        <MenuChoice
          checked={profile === p.name}
          onclick={() => {
            profile = p.name;
            closeMenu();
          }}>{p.name}</MenuChoice
        >
      {/each}
      {@render rememberChoice("menuitemcheckbox")}
    </ContextMenu>
  {:else if menu?.id === "env"}
    <ContextMenu
      x={menu.x}
      y={menu.y}
      label="Environment"
      role="dialog"
      wide
      trigger={menu.trigger}
      onclose={closeMenu}
    >
      <StartupEnvFields {startupEnvs} bind:envValues />
      {@render rememberChoice()}
    </ContextMenu>
  {:else if menu?.id === "base"}
    <BranchMenu
      x={menu.x}
      y={menu.y}
      trigger={menu.trigger}
      label="Base branch"
      selected={baseBranch}
      branches={baseBranchChoices}
      loading={baseBranchesLoading}
      error={baseBranchesError}
      onselect={(branch) => {
        selectedBaseBranch = branch === mainBranch ? "" : branch;
        closeMenu();
      }}
      onclose={closeMenu}
    />
  {:else if menu?.id === "branch"}
    <BranchMenu
      x={menu.x}
      y={menu.y}
      trigger={menu.trigger}
      label="Branch"
      selected={mode === "existing" ? selectedExistingBranch : ""}
      branches={availableBranches}
      loading={availableBranchesLoading}
      error={availableBranchesError}
      naming={{
        name: mode === "new" ? newBranchName : "",
        generatedLabel: issue?.branchName || (autoNameEnabled ? "Name it from the prompt" : "Generate a name"),
        onlyNew:
          lockedBaseBranch !== null
            ? `Starts from ${lockedBaseBranch}.`
            : creatingMultipleAgents
              ? "With several agents, each one gets its own new branch."
              : null,
        onname: nameNewBranch,
      }}
      includeRemote={includeRemoteBranches}
      onincluderemote={(include) => (includeRemoteBranches = include)}
      onselect={selectExistingBranch}
      onclose={closeMenu}
    />
  {/if}
</BaseDialog>

{#snippet rememberChoice(role?: "menuitemcheckbox")}
  <label class="mt-1 flex cursor-pointer items-start gap-2 border-t border-edge px-2 pt-2 pb-1.5 text-xs text-muted">
    <input type="checkbox" {role} bind:checked={rememberProfileAndEnv} class="mt-0.5 shrink-0 accent-accent" />
    Remember profile and environment in this browser
  </label>
{/snippet}
