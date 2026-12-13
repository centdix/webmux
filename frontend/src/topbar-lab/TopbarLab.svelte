<script lang="ts">
  import { THEMES, getTheme, type ThemeKey } from "../lib/themes";
  import { applyTheme, loadSavedTheme } from "../lib/utils";
  import { LINKED_REPOS, NOTIFICATIONS, SCENARIOS } from "./mock";
  import { VARIANTS } from "./variants";

  // `?only=a&scenario=heavy&theme=nord` pins the lab state (screenshots, links).
  const params = new URLSearchParams(location.search);
  let theme = $state<ThemeKey>(getTheme(params.get("theme") ?? loadSavedTheme()).key);
  let only = $state<string | null>(params.get("only"));
  let scenario = $state<string>(params.get("scenario") ?? "typical");
  let toast = $state<string | null>(null);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => applyTheme(theme));
  $effect(() => {
    const url = new URL(location.href);
    for (const [k, v] of [
      ["only", only],
      ["scenario", scenario],
      ["theme", theme],
    ] as const) {
      if (v) url.searchParams.set(k, v);
      else url.searchParams.delete(k);
    }
    history.replaceState(null, "", url);
  });

  let shownVariants = $derived(VARIANTS.filter((v) => !only || v.id === only));
  let shownScenarios = $derived(SCENARIOS.filter((s) => scenario === "all" || s.id === scenario));

  function act(action: string): void {
    toast = action;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast = null), 1500);
  }

  const PHONES = [390, 360];
</script>

{#snippet body(mobile: boolean)}
  <div class="flex flex-1 flex-col gap-1.5 p-3" aria-hidden="true">
    {#each mobile ? [80, 55, 70] : [60, 40, 75, 30] as w}
      <span class="h-2 rounded bg-hover" style="width:{w}%"></span>
    {/each}
  </div>
{/snippet}

<div class="min-h-dvh bg-surface text-primary">
  <header
    class="sticky top-0 z-[60] flex flex-wrap items-center gap-3 border-b border-edge bg-topbar px-5 py-3 text-xs"
  >
    <h1 class="text-sm font-semibold">Top bar lab</h1>
    <div class="flex items-center gap-1">
      <button
        type="button"
        class="rounded px-2 py-1 {only === null ? 'bg-active text-primary' : 'text-muted hover:bg-hover'}"
        onclick={() => (only = null)}>All</button
      >
      {#each VARIANTS as v (v.id)}
        <button
          type="button"
          class="rounded px-2 py-1 {only === v.id ? 'bg-active text-primary' : 'text-muted hover:bg-hover'}"
          title={v.name}
          onclick={() => (only = v.id)}>{v.id.toUpperCase()}</button
        >
      {/each}
    </div>
    <div class="flex items-center gap-1">
      <span class="text-muted">Scenario</span>
      {#each [...SCENARIOS, { id: "all", name: "All scenarios" }] as s (s.id)}
        <button
          type="button"
          class="rounded px-2 py-1 {scenario === s.id ? 'bg-active text-primary' : 'text-muted hover:bg-hover'}"
          title={s.name}
          onclick={() => (scenario = s.id)}>{s.id}</button
        >
      {/each}
    </div>
    <label class="ml-auto flex items-center gap-1.5 text-muted">
      Theme
      <select bind:value={theme} class="h-7 rounded-md border border-edge bg-surface px-1.5 text-primary">
        {#each THEMES as t (t.key)}<option value={t.key}>{t.label}</option>{/each}
      </select>
    </label>
  </header>

  <main class="flex flex-col gap-10 p-5">
    {#each shownVariants as v (v.id)}
      {@const Variant = v.component}
      <section class="flex flex-col gap-3" data-variant={v.id}>
        <div class="flex max-w-[1180px] flex-col gap-1.5 text-xs">
          <h2 class="text-sm font-semibold"><span class="text-accent">{v.id.toUpperCase()}.</span> {v.name}</h2>
          <p class="text-muted">{v.concept}</p>
          <dl class="grid grid-cols-[64px_1fr] gap-x-2 gap-y-1">
            <dt class="text-muted">Mobile</dt>
            <dd>{v.mobile}</dd>
            <dt class="text-success">Pros</dt>
            <dd>{v.pros}</dd>
            <dt class="text-danger">Cons</dt>
            <dd>{v.cons}</dd>
          </dl>
        </div>
        {#each shownScenarios as s (s.id)}
          <div class="flex flex-col gap-1.5">
            {#if shownScenarios.length > 1}<span class="text-[11px] text-muted">{s.name}</span>{/if}
            <div class="flex flex-wrap items-start gap-4">
              <div
                class="flex h-[420px] w-[1000px] flex-col rounded-lg border border-edge shadow-lg"
                data-frame="desktop"
              >
                <Variant
                  worktree={s.worktree}
                  mobile={false}
                  linkedRepos={LINKED_REPOS}
                  notifications={NOTIFICATIONS}
                  unreadCount={2}
                  {act}
                />
                {@render body(false)}
              </div>
              {#each PHONES as w (w)}
                <div
                  class="flex h-[560px] flex-col rounded-[18px] border-4 border-edge shadow-lg"
                  style="width:{w + 8}px"
                  data-frame="phone-{w}"
                >
                  <Variant
                    worktree={s.worktree}
                    mobile={true}
                    linkedRepos={LINKED_REPOS}
                    notifications={NOTIFICATIONS}
                    unreadCount={2}
                    {act}
                  />
                  {@render body(true)}
                  <span class="pb-1 text-center text-[10px] text-muted">{w}px</span>
                </div>
              {/each}
            </div>
          </div>
        {/each}
      </section>
    {/each}
  </main>

  {#if toast}
    <div
      class="fixed bottom-4 left-1/2 z-[70] -translate-x-1/2 rounded-md border border-edge bg-topbar px-3 py-1.5 text-xs shadow-lg"
    >
      {toast}
    </div>
  {/if}
</div>
