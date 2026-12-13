<script lang="ts">
  import ChatIcon from "./ChatIcon.svelte";
  import { createCopyFeedback } from "./copyFeedback.svelte";

  /** A small icon button copying `text`; it turns into a check for a moment once copied. */
  let { text, label = "Copy" }: { text: string; label?: string } = $props();

  const feedback = createCopyFeedback<"text">();
  let copied = $derived(feedback.isCopied("text"));
</script>

<button
  type="button"
  class="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-primary"
  title={copied ? "Copied" : label}
  aria-label={copied ? "Copied" : label}
  onclick={() => feedback.copy("text", text)}
>
  <ChatIcon name={copied ? "check" : "copy"} size={13} class={copied ? "text-success" : ""} />
</button>
