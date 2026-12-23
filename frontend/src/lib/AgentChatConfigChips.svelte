<script lang="ts">
  import ChipButton from "./ChipButton.svelte";
  import ContextMenu from "./ContextMenu.svelte";
  import MenuChoice from "./MenuChoice.svelte";
  import { chipLabel, currentChoiceName, groupConfigChoices, splitConfigOptions } from "./agent-chat-composer";
  import type { AgentChatConfigOption } from "./types";

  /** The session settings the adapter advertises: the model and effort as chips (a select
   *  opens a menu of its choices), the rest in a "More options" menu. */
  let {
    options,
    onconfig,
  }: {
    options: AgentChatConfigOption[];
    onconfig: (configId: string, value: string | boolean) => void;
  } = $props();

  const MORE = "more";

  let menu = $state<{ optionId: string; x: number; y: number; trigger: HTMLElement } | null>(null);
  let split = $derived(splitConfigOptions(options));
  let menuOption = $derived(split.chips.find((option) => option.id === menu?.optionId));

  const MENU_GAP_PX = 6;

  function toggleMenu(event: MouseEvent & { currentTarget: HTMLButtonElement }, optionId: string): void {
    const trigger = event.currentTarget;
    if (menu?.trigger === trigger) {
      menu = null;
      return;
    }
    const rect = trigger.getBoundingClientRect();
    menu = { optionId, x: rect.left, y: rect.top - MENU_GAP_PX, trigger };
  }

  function choose(configId: string, value: string | boolean): void {
    menu = null;
    onconfig(configId, value);
  }
</script>

<div
  class="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]"
  data-testid="agent-chat-settings"
>
  {#each split.chips as option (option.id)}
    {#if option.type === "select"}
      {@const label = chipLabel(option)}
      <ChipButton
        popup="menu"
        open={menu?.optionId === option.id}
        aria-label="{option.name}: {currentChoiceName(option)}"
        title={option.description ?? option.name}
        onclick={(event) => toggleMenu(event, option.id)}
      >
        <span class="max-w-[12rem] truncate">
          {#if label.name}<span class="text-muted">{label.name}:</span>{/if}
          {label.choice}
        </span>
      </ChipButton>
    {:else}
      <ChipButton
        class={option.currentValue ? "bg-active text-primary" : ""}
        aria-pressed={option.currentValue}
        title={option.description ?? undefined}
        onclick={() => onconfig(option.id, !option.currentValue)}
      >
        {option.name}
      </ChipButton>
    {/if}
  {/each}
  {#if split.more.length > 0}
    <ChipButton
      popup="menu"
      open={menu?.optionId === MORE}
      chevron={false}
      aria-label="More options"
      title="More options"
      onclick={(event) => toggleMenu(event, MORE)}
    >
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
        <circle cx="3.5" cy="8" r="1.25" />
        <circle cx="8" cy="8" r="1.25" />
        <circle cx="12.5" cy="8" r="1.25" />
      </svg>
    </ChipButton>
  {/if}
</div>

{#snippet choiceItem(
  optionId: string,
  value: string | boolean,
  checked: boolean,
  name: string,
  description: string | null,
)}
  <MenuChoice {checked} {description} onclick={() => choose(optionId, value)}>{name}</MenuChoice>
{/snippet}

{#snippet groupHeading(name: string)}
  <p role="presentation" class="px-2 pb-0.5 pt-1.5 text-3xs uppercase tracking-[0.12em] text-muted">{name}</p>
{/snippet}

{#if menu?.optionId === MORE}
  <ContextMenu x={menu.x} y={menu.y} above label="More options" trigger={menu.trigger} onclose={() => (menu = null)}>
    {#each split.more as option (option.id)}
      {#if option.type === "boolean"}
        {@render choiceItem(option.id, !option.currentValue, option.currentValue, option.name, option.description)}
      {:else}
        {@render groupHeading(option.name)}
        {#each option.options as choice (choice.value)}
          {@render choiceItem(
            option.id,
            choice.value,
            choice.value === option.currentValue,
            choice.name,
            choice.description,
          )}
        {/each}
      {/if}
    {/each}
  </ContextMenu>
{:else if menu && menuOption?.type === "select"}
  {@const option = menuOption}
  <ContextMenu x={menu.x} y={menu.y} above label={option.name} trigger={menu.trigger} onclose={() => (menu = null)}>
    {#each groupConfigChoices(option) as group, index (index)}
      {#if group.group}
        {@render groupHeading(group.group)}
      {/if}
      {#each group.choices as choice (choice.value)}
        {@render choiceItem(
          option.id,
          choice.value,
          choice.value === option.currentValue,
          choice.name,
          choice.description,
        )}
      {/each}
    {/each}
  </ContextMenu>
{/if}
