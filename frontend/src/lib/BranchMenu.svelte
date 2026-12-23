<script lang="ts">
  import ContextMenu from "./ContextMenu.svelte";
  import MenuChoice from "./MenuChoice.svelte";
  import Toggle from "./Toggle.svelte";
  import { toBranchName } from "./create-worktree";
  import type { AvailableBranch } from "./types";
  import { searchMatch } from "./utils";

  /** Finds a branch by name; with `naming`, the same field also names a new one. */
  let {
    x,
    y,
    trigger,
    label,
    selected,
    branches,
    loading = false,
    error = null,
    naming,
    includeRemote,
    onincluderemote,
    onselect,
    onclose,
  }: {
    x: number;
    y: number;
    trigger: HTMLElement;
    label: string;
    selected: string;
    branches: AvailableBranch[];
    loading?: boolean;
    error?: string | null;
    naming?: {
      /** The new branch's name so far, empty to have one generated. */
      name: string;
      /** The choice that leaves the name to the server. */
      generatedLabel: string;
      /** Why only a new branch will do, instead of the existing ones. */
      onlyNew: string | null;
      onname: (name: string) => void;
    };
    includeRemote?: boolean;
    onincluderemote?: (include: boolean) => void;
    onselect: (branch: string) => void;
    onclose: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  const initialQuery = naming?.name ?? "";
  let query = $state(initialQuery);
  /** Empty while the field still holds the name it opened with. */
  let search = $derived(query === initialQuery ? "" : query.trim());
  let matches = $derived(
    naming?.onlyNew ? [] : search ? branches.filter((branch) => searchMatch(search, branch.name)) : branches,
  );
  let typedName = $derived(naming ? toBranchName(search) : "");
  let exactMatch = $derived(matches.find((branch) => branch.name === (typedName || search)));

  function pickTyped(): void {
    if (exactMatch) onselect(exactMatch.name);
    else if (naming) naming.onname(typedName);
    else if (matches[0]) onselect(matches[0].name);
  }

  /** Clicking away keeps a name that was typed: the click may be on Create. */
  function dismiss(event: Event): void {
    if (naming && search && event.type !== "keydown") pickTyped();
    else onclose();
  }

  function handleEnter(event: KeyboardEvent): void {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (query === initialQuery) onclose();
    else pickTyped();
  }
</script>

<ContextMenu {x} {y} {label} {trigger} role="dialog" wide onclose={dismiss}>
  <input
    type="text"
    class="mb-1 w-full rounded-md border border-edge bg-surface px-2 py-1.5 text-xs text-primary placeholder:text-muted/70 outline-none focus:border-accent"
    aria-label={naming ? "Branch name" : "Search branches"}
    placeholder={!naming ? "Search branches" : naming.onlyNew ? "Name the new branch" : "Name a new branch or find one"}
    autocomplete="off"
    spellcheck="false"
    bind:value={query}
    onfocus={(event) => event.currentTarget.select()}
    onkeydown={handleEnter}
  />
  {#if naming}
    {#if !search}
      <MenuChoice checked={!selected && !naming.name} onclick={() => naming.onname("")}>
        {naming.generatedLabel}
      </MenuChoice>
    {:else if !exactMatch}
      <MenuChoice checked={false} onclick={pickTyped}>
        Create <span class="font-mono break-all">{typedName}</span>
      </MenuChoice>
    {/if}
  {/if}
  {#if naming?.onlyNew}
    <p class="px-2 py-1.5 text-2xs text-muted">{naming.onlyNew}</p>
  {:else}
    <div class="flex min-h-7 items-center gap-2 px-2 text-2xs text-muted">
      <span class="flex-1">{naming ? "Existing branches" : "Branches"}</span>
      {#if loading && branches.length > 0}
        <span class="text-warning">Updating...</span>
      {:else if error && branches.length > 0}
        <span class="text-danger">Update failed</span>
      {/if}
      {#if includeRemote !== undefined}
        <label class="flex cursor-pointer items-center gap-1.5">
          Include remote
          <Toggle size="sm" checked={includeRemote} ontoggle={onincluderemote} aria-label="Include remote branches" />
        </label>
      {/if}
    </div>
    {#if matches.length > 0}
      <ul class="max-h-52 overflow-y-auto">
        {#each matches as branch (branch.name)}
          <li>
            <MenuChoice checked={branch.name === selected} onclick={() => onselect(branch.name)}>
              <span class="font-mono break-all">{branch.name}</span>
            </MenuChoice>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="px-2 py-1.5 text-xs text-muted">
        {#if loading}
          Loading branches...
        {:else if error}
          Failed to load branches: {error}
        {:else}
          No matching branches
        {/if}
      </p>
    {/if}
  {/if}
</ContextMenu>
