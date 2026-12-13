<script lang="ts">
  import ActionCard from "./ActionCard.svelte";
  import Btn from "./Btn.svelte";
  import ChoiceField from "./ChoiceField.svelte";
  import { buildElicitationContent } from "./agent-chat";
  import type { AgentChatElicitationAnswerRequest, AgentChatElicitationField, AgentChatItem } from "./types";

  /** A question the agent asks (Claude's AskUserQuestion, Codex's request_user_input). Always
   *  refusable: Decline answers without content. */
  let {
    item,
    busy = false,
    onanswer,
  }: {
    item: Extract<AgentChatItem, { type: "elicitation" }>;
    busy?: boolean;
    onanswer: (answer: AgentChatElicitationAnswerRequest) => void;
  } = $props();

  let choices = $state<Record<string, string[]>>({});
  let texts = $state<Record<string, string>>({});

  const statusLabels = { pending: null, accepted: "Answered", declined: "Declined", cancelled: "Cancelled" };
  let settled = $derived(item.status !== "pending");
  let disabled = $derived(settled || busy);
  let content = $derived(buildElicitationContent(item.fields, choices, texts));

  function fieldOptions(
    field: AgentChatElicitationField,
  ): Array<{ value: string; label: string; description: string | null }> {
    if (field.kind === "boolean") {
      return [
        { value: "true", label: "Yes", description: null },
        { value: "false", label: "No", description: null },
      ];
    }
    return field.options.map((option) => ({
      value: option.value,
      label: option.title,
      description: option.description,
    }));
  }

  /** What the field shows as picked: the user's choice, or the recorded answer once settled. */
  function pickedOf(field: AgentChatElicitationField): string[] {
    const answered = item.answer?.[field.key];
    if (settled && answered !== undefined) return Array.isArray(answered) ? answered : [String(answered)];
    return choices[field.key] ?? [];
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

  function takesText(field: AgentChatElicitationField): boolean {
    return (
      field.kind === "number" || field.kind === "integer" || (field.kind === "string" && field.options.length === 0)
    );
  }

  function submit(): void {
    if (content) onanswer({ action: "accept", content });
  }
</script>

{#snippet actions()}
  <Btn variant="danger-outline" {disabled} onclick={() => onanswer({ action: "decline" })}>Decline</Btn>
  <Btn variant="cta" disabled={disabled || content === null} onclick={submit}>Submit answer</Btn>
{/snippet}

<ActionCard label="Question" status={statusLabels[item.status]} {actions}>
  {#if item.message}
    <div class="text-sm text-primary whitespace-pre-wrap break-words">{item.message}</div>
  {/if}
  {#each item.fields as field (field.key)}
    <ChoiceField
      header={field.title}
      prompt={field.description}
      options={takesText(field) ? [] : fieldOptions(field)}
      selected={pickedOf(field)}
      {disabled}
      ontoggle={(value) => toggle(field, value)}
      custom={settled ? String(item.answer?.[field.key] ?? "") : (texts[field.key] ?? "")}
      customPlaceholder={field.required ? "Answer (required)" : "Answer (optional)"}
      oncustom={takesText(field) ? (value) => (texts = { ...texts, [field.key]: value }) : undefined}
    />
  {/each}
</ActionCard>
