<script lang="ts">
  import type { Snippet } from "svelte";
  import { on } from "svelte/events";
  import AgentChatRequestFrame from "./AgentChatRequestFrame.svelte";
  import AgentChatRequestRecord from "./AgentChatRequestRecord.svelte";
  import Btn from "./Btn.svelte";
  import ChoiceField from "./ChoiceField.svelte";
  import { buildElicitationContent } from "./agent-chat";
  import {
    elicitationAnswerText,
    elicitationFieldOptions,
    elicitationShortcutTargets,
    elicitationTakesText,
    shortcutDigit,
    shortcutHint,
  } from "./agent-chat-composer";
  import type { AgentChatElicitationAnswerRequest, AgentChatElicitationField, AgentChatItem } from "./types";
  import { IS_MAC } from "./utils";

  /** A question the agent asks (Claude's AskUserQuestion, Codex's request_user_input). Pending,
   *  it docks on the composer and ⌘1…⌘9 pressed inside `shortcutScope` pick its options; settled,
   *  it is a one-line record. Always refusable: Decline answers without content. */
  let {
    item,
    busy = false,
    aside,
    shortcutScope = null,
    onanswer,
  }: {
    item: Extract<AgentChatItem, { type: "elicitation" }>;
    busy?: boolean;
    aside?: Snippet;
    /** Where the ⌘1…⌘9 shortcuts listen (the chat panel); none without it. */
    shortcutScope?: HTMLElement | null;
    onanswer: (answer: AgentChatElicitationAnswerRequest) => void;
  } = $props();

  let choices = $state<Record<string, string[]>>({});
  let texts = $state<Record<string, string>>({});

  const outcomes = { accepted: "Answered", declined: "Declined", cancelled: "Cancelled" };
  let pending = $derived(item.status === "pending");
  let content = $derived(buildElicitationContent(item.fields, choices, texts));
  let targets = $derived(elicitationShortcutTargets(item.fields));

  $effect(() => {
    if (shortcutScope && pending) return on(shortcutScope, "keydown", handleShortcut);
  });

  function hintsFor(field: AgentChatElicitationField): Array<string | null> {
    if (!shortcutScope) return [];
    return elicitationFieldOptions(field).map((option) => {
      const index = targets.findIndex((target) => target.fieldKey === field.key && target.value === option.value);
      return index === -1 ? null : shortcutHint(index + 1, IS_MAC);
    });
  }

  function toggle(field: AgentChatElicitationField, value: string): void {
    const current = choices[field.key] ?? [];
    const next =
      field.kind === "multi_select"
        ? current.includes(value)
          ? current.filter((entry) => entry !== value)
          : [...current, value]
        : current.includes(value)
          ? []
          : [value];
    choices = { ...choices, [field.key]: next };
  }

  function handleShortcut(event: KeyboardEvent): void {
    if (busy || event.repeat || event.defaultPrevented || event.isComposing) return;
    const digit = shortcutDigit(event, IS_MAC);
    const target = digit === null ? undefined : targets[digit - 1];
    const field = item.fields.find((entry) => entry.key === target?.fieldKey);
    if (!target || !field) return;
    event.preventDefault();
    toggle(field, target.value);
  }

  function submit(): void {
    if (content) onanswer({ action: "accept", content });
  }
</script>

{#snippet buttons()}
  <Btn variant="danger-outline" disabled={busy} onclick={() => onanswer({ action: "decline" })}>Decline</Btn>
  <Btn variant="cta" disabled={busy || content === null} onclick={submit}>Submit answer</Btn>
{/snippet}

{#if item.status !== "pending"}
  <AgentChatRequestRecord
    outcome={outcomes[item.status]}
    title={item.message || "Question"}
    detail={elicitationAnswerText(item)}
    positive={item.status === "accepted"}
  />
{:else}
  <AgentChatRequestFrame kind="question" label="Question" {aside} actions={buttons}>
    {#if item.message}
      <div class="whitespace-pre-wrap break-words text-sm text-primary">{item.message}</div>
    {/if}
    {#each item.fields as field (field.key)}
      <ChoiceField
        header={field.title}
        prompt={field.description}
        options={elicitationFieldOptions(field)}
        selected={choices[field.key] ?? []}
        multiple={field.kind === "multi_select"}
        shortcuts={hintsFor(field)}
        disabled={busy}
        ontoggle={(value) => toggle(field, value)}
        custom={texts[field.key] ?? ""}
        customPlaceholder={field.required ? "Answer (required)" : "Answer (optional)"}
        oncustom={elicitationTakesText(field) ? (value) => (texts = { ...texts, [field.key]: value }) : undefined}
      />
    {/each}
  </AgentChatRequestFrame>
{/if}
