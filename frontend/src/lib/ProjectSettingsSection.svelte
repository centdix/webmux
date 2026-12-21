<script lang="ts">
  import { untrack } from "svelte";
  import { errorMessage } from "./utils";
  import SettingToggle from "./SettingToggle.svelte";
  import Btn from "./Btn.svelte";
  import { projectApi } from "./api";
  import type { ProjectCache } from "./project-cache.svelte";
  import type { AgentId, AppConfig } from "./types";

  let {
    project,
    name,
    configs,
    defaultExpanded,
  }: {
    project: string;
    name: string;
    /** Each project's config: read for the toggles, updated once they save. */
    configs: ProjectCache<AppConfig>;
    defaultExpanded: boolean;
  } = $props();

  const bodyId = $props.id();
  let expanded = $state(untrack(() => defaultExpanded));
  let config = $derived(configs.get(project));
  let savingAgent = $state(false);
  let pendingAgent = $state<AgentId | null>(null);
  let agentError = $state<string | null>(null);
  let defaultAgent = $derived(pendingAgent ?? config?.defaultAgentId);

  type ToggleKey = "autoCreate" | "autoRemove";
  /** Toggles being saved, at the value they are being saved to. */
  let pending = $state<Partial<Record<ToggleKey, boolean>>>({});
  let toggleError = $state<string | null>(null);

  let autoCreate = $derived(pending.autoCreate ?? config?.linearAutoCreateWorktrees ?? false);
  let autoRemove = $derived(pending.autoRemove ?? config?.autoRemoveOnMerge ?? false);

  // A section loads its project's config the first time it is expanded.
  $effect(() => {
    if (!expanded) return;
    configs.ensure(project);
  });

  /** Save a toggle, showing it at `enabled` meanwhile, then put the saved value in the config. */
  function saveToggle(
    key: ToggleKey,
    enabled: boolean,
    save: () => Promise<{ enabled: boolean }>,
    apply: (config: AppConfig, enabled: boolean) => AppConfig,
  ): void {
    pending = { ...pending, [key]: enabled };
    toggleError = null;
    save()
      .then((result) => configs.update(project, (c) => apply(c, result.enabled)))
      .catch((err: unknown) => (toggleError = errorMessage(err)))
      .finally(() => {
        const { [key]: _saved, ...rest } = pending;
        pending = rest;
      });
  }

  async function saveDefaultAgent(agent: AgentId | null): Promise<void> {
    pendingAgent = agent;
    savingAgent = true;
    agentError = null;
    try {
      const { defaultAgentId, localDefaultAgentId } = await projectApi(project).updateDefaultAgent({ body: { agent } });
      configs.update(project, (current) => ({ ...current, defaultAgentId, localDefaultAgentId }));
    } catch (err: unknown) {
      agentError = errorMessage(err);
    } finally {
      savingAgent = false;
      pendingAgent = null;
    }
  }

  function handleAutoCreateToggle(enabled: boolean): void {
    saveToggle(
      "autoCreate",
      enabled,
      () => projectApi(project).setLinearAutoCreate({ body: { enabled } }),
      (c, saved) => ({ ...c, linearAutoCreateWorktrees: saved }),
    );
  }

  function handleAutoRemoveToggle(enabled: boolean): void {
    saveToggle(
      "autoRemove",
      enabled,
      () => projectApi(project).setAutoRemoveOnMerge({ body: { enabled } }),
      (c, saved) => ({ ...c, autoRemoveOnMerge: saved }),
    );
  }
</script>

<section class="rounded-lg border border-edge" aria-label={name}>
  <h3 class="m-0">
    <button
      type="button"
      class="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-[13px] font-semibold text-primary bg-transparent border-none cursor-pointer hover:bg-hover rounded-lg"
      aria-expanded={expanded}
      aria-controls={bodyId}
      onclick={() => (expanded = !expanded)}
    >
      <span class="min-w-0 truncate">{name}</span>
      <span class="text-[10px] text-muted" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
    </button>
  </h3>

  {#if expanded}
    <div id={bodyId} class="px-3 pb-3 space-y-4">
      <div>
        <label class="block text-xs text-muted mb-2" for={`${bodyId}-agent`}>Default agent</label>
        <div class="flex flex-wrap items-center gap-2">
          <select
            id={`${bodyId}-agent`}
            class="rounded-md border border-edge bg-surface text-primary text-[13px] px-2 py-1"
            disabled={!config || savingAgent}
            bind:value={
              () => defaultAgent,
              (agent) => {
                if (agent !== undefined) void saveDefaultAgent(agent);
              }
            }
          >
            {#each config?.agents ?? [] as agent (agent.id)}
              <option value={agent.id}>{agent.label}</option>
            {/each}
          </select>
          {#if config?.localDefaultAgentId}
            <Btn type="button" disabled={savingAgent} onclick={() => saveDefaultAgent(null)}
              >Reset to project default</Btn
            >
          {/if}
        </div>
        <p class="text-[11px] text-muted mt-1.5">
          Used for new worktrees and when opening unmanaged worktrees. Changes are saved in <code
            >.webmux.local.yaml</code
          >.
        </p>
        {#if agentError}
          <p class="text-[12px] text-danger" role="alert">{agentError}</p>
        {/if}
      </div>

      <div>
        <span class="block text-xs text-muted mb-2">Linear</span>
        <SettingToggle
          title="Auto-create worktrees"
          description={'Automatically create worktrees for Todo Linear tickets with the "webmux" label. Every project with this on acts on the same tickets unless its config sets integrations.linear.watchTeams.'}
          checked={autoCreate}
          disabled={!config || pending.autoCreate !== undefined}
          ontoggle={handleAutoCreateToggle}
          aria-label={`Auto-create worktrees for Linear tickets in ${name}`}
        />
      </div>

      <div>
        <span class="block text-xs text-muted mb-2">GitHub</span>
        <SettingToggle
          title="Auto-remove on merge"
          description="Automatically remove worktrees when their PR is merged on GitHub."
          checked={autoRemove}
          disabled={!config || pending.autoRemove !== undefined}
          ontoggle={handleAutoRemoveToggle}
          aria-label={`Auto-remove worktrees on PR merge in ${name}`}
        />
      </div>

      {#if toggleError}
        <p class="text-[12px] text-danger" role="alert">{toggleError}</p>
      {/if}
    </div>
  {/if}
</section>
