<script lang="ts">
  import { isSubmitShortcut } from "./utils";
  import Btn from "./Btn.svelte";

  let {
    location,
    quote,
    initialText = "",
    isNew,
    ontextchange,
    onsave,
    oncancel,
    ondelete,
  }: {
    /** Where the quote is, when the quote alone doesn't say. */
    location?: string;
    /** Omitted when the location is enough. */
    quote?: string;
    initialText?: string;
    isNew: boolean;
    ontextchange: (text: string) => void;
    onsave: (text: string) => void;
    oncancel: () => void;
    ondelete?: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  let text = $state(initialText);
  let canSave = $derived(text.trim().length > 0);

  function save(): void {
    if (canSave) onsave(text.trim());
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      // Inside the mobile dialog, Escape would otherwise close the whole viewer.
      event.preventDefault();
      event.stopPropagation();
      oncancel();
    } else if (isSubmitShortcut(event)) {
      // Once the comment is saved, the review around the editor would send it.
      event.preventDefault();
      event.stopPropagation();
      save();
    }
  }

  function focus(node: HTMLTextAreaElement): void {
    node.focus();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  class="flex flex-col gap-2 border-t border-edge bg-surface p-3"
  role="group"
  aria-label={isNew ? "New comment" : "Edit comment"}
  onkeydown={handleKeydown}
>
  {#if location}
    <span class="font-mono text-[11px] text-accent break-all">{location}</span>
  {/if}
  {#if quote}
    <blockquote
      class="m-0 max-h-20 overflow-auto border-l-2 border-accent pl-2 text-[12px] text-muted whitespace-pre-wrap"
    >
      {quote}
    </blockquote>
  {/if}
  <textarea
    rows="3"
    use:focus
    class="w-full px-2.5 py-1.5 rounded-md border border-edge bg-surface text-primary text-[13px] placeholder:text-muted/50 outline-none focus:border-accent resize-y"
    placeholder="Comment for the agent…"
    aria-label="Comment"
    bind:value={text}
    oninput={(event: Event & { currentTarget: HTMLTextAreaElement }) => ontextchange(event.currentTarget.value)}
  ></textarea>
  <div class="flex items-center gap-2">
    {#if ondelete}
      <Btn small variant="danger-outline" onclick={ondelete}>Delete</Btn>
    {/if}
    <span class="flex-1"></span>
    <Btn small onclick={oncancel}>Cancel</Btn>
    <Btn small variant="cta" disabled={!canSave} onclick={save} title="Cmd/Ctrl+Enter"
      >{isNew ? "Add comment" : "Save"}</Btn
    >
  </div>
</div>
