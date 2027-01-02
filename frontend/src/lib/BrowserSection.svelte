<script lang="ts">
  import { BROWSER_EXTENSION_ZIP } from "@webmux/api-contract";
  import { disconnectBrowser, fetchBrowser } from "./api";
  import { errorMessage } from "./utils";
  import Btn, { btnClass } from "./Btn.svelte";
  import CopyButton from "./CopyButton.svelte";
  import type { BrowserStatus } from "./types";

  const POLL_INTERVAL_MS = 3000;
  const EXTENSIONS_URL = "chrome://extensions";

  let status = $state.raw<BrowserStatus | null>(null);
  let statusError = $state<string | null>(null);
  let disconnecting = $state(false);
  let disconnectError = $state<string | null>(null);

  $effect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    async function poll(): Promise<void> {
      try {
        const latest = await fetchBrowser();
        // An answer from before the disconnect would show the browser as still connected.
        if (!disconnecting) status = latest;
        statusError = null;
      } catch (err: unknown) {
        statusError = errorMessage(err);
      }
      if (!stopped) timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
    }

    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  });

  async function handleDisconnect(): Promise<void> {
    disconnecting = true;
    disconnectError = null;
    try {
      await disconnectBrowser();
      status = { state: "disconnected" };
    } catch (err: unknown) {
      disconnectError = errorMessage(err);
    } finally {
      disconnecting = false;
    }
  }
</script>

{#snippet download()}
  <a href="/{BROWSER_EXTENSION_ZIP}" download class="{btnClass('cta')} shrink-0 no-underline">Download extension</a>
{/snippet}

{#snippet extensionsUrl()}
  <!-- Chrome blocks links to its own pages. -->
  <span class="-my-1 inline-flex items-center gap-0.5 align-middle">
    <code class="text-accent/80">{EXTENSIONS_URL}</code><CopyButton text={EXTENSIONS_URL} label="Copy address" />
  </span>
{/snippet}

<div class="mb-5">
  <span class="block text-xs text-muted mb-2">Browser</span>
  <div class="rounded-lg border border-edge bg-surface/40 p-3">
    {#if status?.state === "connected"}
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          <p class="flex items-center gap-1.5 text-[13px] text-primary">
            <span class="h-[7px] w-[7px] shrink-0 rounded-full bg-success" aria-hidden="true"></span>
            Connected
          </p>
          <p class="mt-0.5 text-[11px] text-muted">
            {status.browser.name}, extension {status.browser.extensionVersion}
          </p>
          <p class="mt-0.5 text-[11px] text-muted break-all">via {status.browser.origin}</p>
        </div>
        <Btn type="button" class="shrink-0" disabled={disconnecting} onclick={() => void handleDisconnect()}>
          {disconnecting ? "Disconnecting..." : "Disconnect"}
        </Btn>
      </div>
      {#if disconnectError}
        <p class="text-[12px] text-danger mt-1.5" role="alert">{disconnectError}</p>
      {/if}
    {:else if status?.state === "incompatible"}
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="min-w-0">
          <p class="text-[13px] text-warning">The extension doesn't match this webmux</p>
          <p class="mt-0.5 text-[11px] text-muted">
            {status.browser.name} has version {status.browser.extensionVersion}.
          </p>
        </div>
        {@render download()}
      </div>
      <p class="mt-3 text-[12px] text-primary">
        Download it again, unzip it over the old folder, then reload it in {@render extensionsUrl()}
      </p>
    {:else if status}
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="min-w-0">
          <p class="text-[13px] text-primary">Let agents use your Chrome</p>
          <p class="mt-0.5 text-[11px] text-muted">They can open and control pages with your logins.</p>
        </div>
        {@render download()}
      </div>
      <p class="mt-3 text-[12px] text-primary">
        Use a separate Chrome profile: every agent can use any site it is logged into.
      </p>
      <ol class="mt-2 list-decimal space-y-1 pl-5 text-[12px] text-primary marker:text-muted">
        <li>Unzip the download.</li>
        <li>Open {@render extensionsUrl()} and turn on <strong>Developer mode</strong>.</li>
        <li>Click <strong>Load unpacked</strong> and pick the unzipped folder.</li>
        <li>Come back to this page, click the webmux icon in Chrome's toolbar, then <strong>Connect</strong>.</li>
      </ol>
    {:else if !statusError}
      <p class="text-[12px] text-muted">Loading browser...</p>
    {/if}
    {#if statusError}
      <p class="text-[12px] text-danger {status ? 'mt-1.5' : ''}" role="alert">{statusError}</p>
    {/if}
  </div>
</div>
