<script lang="ts">
  const { command, wrap = false }: { command: string; wrap?: boolean } = $props();
</script>

<div class="rounded-xl border border-edge bg-sidebar px-4 py-3">
  <pre class="text-sm leading-relaxed text-accent {wrap ? 'whitespace-pre-wrap' : 'overflow-x-auto'}"><code>{command}</code></pre>
</div>
