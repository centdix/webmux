<script lang="ts">
  import ContextMenu from "./ContextMenu.svelte";
  import MenuChoice from "./MenuChoice.svelte";
  import { groupConfigChoices } from "./agent-chat-composer";
  import { fetchAgentModels } from "./api";
  import type { AgentChatConfigSelectOption, BuiltInAgentId } from "./types";
  import { errorMessage } from "./utils";

  /** Picks the model an agent starts on, among those the agent itself lists. */
  let {
    x,
    y,
    trigger,
    agentId,
    agentLabel,
    selected,
    onselect,
    onclose,
  }: {
    x: number;
    y: number;
    trigger: HTMLElement;
    agentId: BuiltInAgentId;
    agentLabel: string;
    selected: string | null;
    /** `null` leaves the model to the agent. */
    onselect: (model: AgentChatConfigSelectOption | null) => void;
    onclose: () => void;
  } = $props();

  let models = $derived(fetchAgentModels(agentId));
</script>

<ContextMenu {x} {y} label="{agentLabel} model" {trigger} {onclose}>
  <MenuChoice checked={selected === null} onclick={() => onselect(null)}>Default</MenuChoice>
  {#await models}
    <p class="px-2 py-1.5 text-xs text-muted" role="presentation">Loading models...</p>
  {:then options}
    {#each groupConfigChoices({ options }) as group, index (index)}
      {#if group.group}
        <p role="presentation" class="px-2 pt-1.5 pb-0.5 text-3xs tracking-[0.12em] text-muted uppercase">
          {group.group}
        </p>
      {/if}
      {#each group.choices as model (model.value)}
        <MenuChoice checked={model.value === selected} description={model.description} onclick={() => onselect(model)}
          >{model.name}</MenuChoice
        >
      {/each}
    {/each}
  {:catch error}
    <p class="px-2 py-1.5 text-xs text-muted" role="presentation">Failed to load models: {errorMessage(error)}</p>
  {/await}
</ContextMenu>
