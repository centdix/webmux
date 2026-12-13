<script lang="ts">
  import type { ServiceStatus } from "./types";
  import TopBarMenu from "./TopBarMenu.svelte";

  let { services, mobile = false }: { services: ServiceStatus[]; mobile?: boolean } = $props();

  let shown = $derived(services.filter((svc) => svc.port));
  let running = $derived(shown.filter((svc) => svc.running).length);
  let open = $state(false);

  function serviceUrl(svc: ServiceStatus): string {
    return svc.url ?? `${window.location.protocol}//${window.location.hostname}:${svc.port}`;
  }
</script>

<TopBarMenu title="Services" bind:open>
  {#snippet icon()}
    <span class="flex items-center gap-1.5 text-xs font-medium">
      <span class="h-[7px] w-[7px] rounded-full {running > 0 ? 'bg-success' : 'bg-muted'}"></span>
      {#if !mobile}<span>Services</span>{/if}
      <span class="rounded-full bg-hover px-1.5 text-[10.5px] leading-4 font-semibold text-primary"
        >{running}/{shown.length}</span
      >
      <svg
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </span>
  {/snippet}

  <ul class="list-none p-1">
    {#each shown as svc (svc.name)}
      <li>
        {#if svc.running}
          <a
            href={serviceUrl(svc)}
            target="_blank"
            rel="noopener"
            class="flex items-center gap-2 rounded px-2 py-1.5 text-xs text-primary no-underline hover:bg-hover"
            onclick={() => (open = false)}
          >
            <span class="h-[7px] w-[7px] shrink-0 rounded-full bg-success"></span>
            <span class="flex-1 truncate">{svc.name}</span>
            <span class="font-mono text-[11px] text-muted">:{svc.port}</span>
          </a>
        {:else}
          <span class="flex items-center gap-2 px-2 py-1.5 text-xs text-muted">
            <span class="h-[7px] w-[7px] shrink-0 rounded-full bg-muted/50"></span>
            <span class="flex-1 truncate">{svc.name}</span>
            <span class="font-mono text-[11px]">:{svc.port}</span>
            <span class="text-[10px]">stopped</span>
          </span>
        {/if}
      </li>
    {/each}
  </ul>
</TopBarMenu>
