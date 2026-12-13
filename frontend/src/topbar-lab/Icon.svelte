<script lang="ts" module>
  export type IconName =
    | "menu"
    | "bell"
    | "gear"
    | "files"
    | "more"
    | "more-v"
    | "x"
    | "archive"
    | "restore"
    | "trash"
    | "edit"
    | "external"
    | "branch"
    | "chevron-down"
    | "chevron-right"
    | "chat"
    | "terminal"
    | "power"
    | "pr"
    | "pr-merged"
    | "pr-draft"
    | "comment"
    | "check"
    | "dot"
    | "server"
    | "code"
    | "copy"
    | "folder";
</script>

<script lang="ts">
  let { name, size = 16, class: className = "" }: { name: IconName; size?: number; class?: string } = $props();
</script>

<!-- Lab-only icon set (lucide paths) so every variant draws the same glyphs. -->
<svg
  class="shrink-0 {className}"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#if name === "menu"}<path d="M3 6h18M3 12h18M3 18h18" />
  {:else if name === "bell"}<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path
      d="M10.3 21a1.94 1.94 0 0 0 3.4 0"
    />
  {:else if name === "gear"}<path
      d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
    /><circle cx="12" cy="12" r="3" />
  {:else if name === "files"}<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" /><path
      d="M14 2v5h6"
    /><path d="M9 13h6M9 17h4" />
  {:else if name === "more"}<circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle
      cx="19"
      cy="12"
      r="1"
    />
  {:else if name === "more-v"}<circle cx="12" cy="5" r="1" /><circle cx="12" cy="12" r="1" /><circle
      cx="12"
      cy="19"
      r="1"
    />
  {:else if name === "x"}<path d="M18 6 6 18M6 6l12 12" />
  {:else if name === "archive"}<rect width="20" height="5" x="2" y="3" rx="1" /><path
      d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4"
    />
  {:else if name === "restore"}<path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" />
  {:else if name === "trash"}<path
      d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"
    />
  {:else if name === "edit"}<path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
  {:else if name === "external"}<path d="M7 17 17 7M7 7h10v10" />
  {:else if name === "branch"}<circle cx="6" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><circle
      cx="18"
      cy="6"
      r="3"
    /><path d="M6 9v6M18 9a9 9 0 0 1-9 9" />
  {:else if name === "chevron-down"}<path d="m6 9 6 6 6-6" />
  {:else if name === "chevron-right"}<path d="m9 18 6-6-6-6" />
  {:else if name === "chat"}<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  {:else if name === "terminal"}<path d="m4 17 6-6-6-6M12 19h8" />
  {:else if name === "power"}<path d="M12 2v10" /><path d="M18.4 6.6a9 9 0 1 1-12.77.04" />
  {:else if name === "pr"}<circle cx="6" cy="6" r="3" /><circle cx="18" cy="18" r="3" /><path
      d="M6 9v12M13 6h3a2 2 0 0 1 2 2v7"
    />
  {:else if name === "pr-merged"}<circle cx="18" cy="18" r="3" /><circle cx="6" cy="6" r="3" /><path
      d="M6 21V9a9 9 0 0 0 9 9"
    />
  {:else if name === "pr-draft"}<circle cx="6" cy="6" r="3" /><circle cx="18" cy="18" r="3" /><path
      d="M6 9v12M18 6v.01M18 11v.01"
    />
  {:else if name === "comment"}<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  {:else if name === "check"}<path d="M20 6 9 17l-5-5" />
  {:else if name === "dot"}<circle cx="12" cy="12" r="4" fill="currentColor" />
  {:else if name === "server"}<rect width="20" height="8" x="2" y="2" rx="2" /><rect
      width="20"
      height="8"
      x="2"
      y="14"
      rx="2"
    /><path d="M6 6h.01M6 18h.01" />
  {:else if name === "code"}<path d="m16 18 6-6-6-6M8 6l-6 6 6 6" />
  {:else if name === "copy"}<rect width="14" height="14" x="8" y="8" rx="2" /><path
      d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"
    />
  {:else if name === "folder"}<path
      d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"
    />
  {/if}
</svg>
