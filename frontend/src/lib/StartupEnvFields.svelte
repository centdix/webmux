<script lang="ts">
  import Toggle from "./Toggle.svelte";

  let {
    startupEnvs = {},
    envValues = $bindable({}),
  }: {
    startupEnvs: Record<string, string | boolean>;
    envValues: Record<string, string | boolean>;
  } = $props();
</script>

<div class="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-x-3 gap-y-2 px-2 pt-1 pb-2">
  {#each Object.keys(startupEnvs) as key (key)}
    <label class="font-mono text-2xs break-all text-muted" for="wt-env-{key}">{key}</label>
    {#if typeof startupEnvs[key] === "boolean"}
      <Toggle
        id="wt-env-{key}"
        aria-label={key}
        bind:checked={() => envValues[key] as boolean, (v) => (envValues[key] = v)}
      />
    {:else}
      <input
        id="wt-env-{key}"
        type="text"
        class="w-full rounded-md border border-edge bg-surface px-2 py-1.5 text-xs text-primary outline-none focus:border-accent"
        bind:value={() => envValues[key], (v) => (envValues[key] = v)}
      />
    {/if}
  {/each}
</div>
