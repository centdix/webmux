<script lang="ts">
  import ActionCard from "./ActionCard.svelte";
  import Btn from "./Btn.svelte";
  import ChoiceField from "./ChoiceField.svelte";
  import { formatAskUserQuestionAnswer } from "./ask-user-question";
  import type { AskUserQuestionInput } from "./types";

  interface Props {
    input: AskUserQuestionInput;
    disabled: boolean;
    onSubmit: (text: string) => void;
  }

  const { input, disabled, onSubmit }: Props = $props();

  // One single-select question can answer on a single tap; anything else
  // (multiple questions, or a multi-select) needs an explicit Submit.
  const autoSend = $derived(input.questions.length === 1 && input.questions[0]?.multiSelect !== true);

  let selections = $state<Record<number, string[]>>({});
  let customText = $state<Record<number, string>>({});

  function setSelection(qIndex: number, next: string[]): void {
    selections = { ...selections, [qIndex]: next };
  }

  function setCustom(qIndex: number, value: string): void {
    customText = { ...customText, [qIndex]: value };
  }

  function buildAnswers(): Array<{ header: string; values: string[] }> {
    return input.questions.map((question, index) => {
      const custom = customText[index]?.trim() ?? "";
      const values = [...(selections[index] ?? [])];
      if (custom.length > 0) values.push(custom);
      return { header: question.header, values };
    });
  }

  const canSubmit = $derived(!disabled && buildAnswers().some((answer) => answer.values.length > 0));

  function submitSingle(header: string, value: string): void {
    onSubmit(formatAskUserQuestionAnswer([{ header, values: [value] }]));
  }

  function submitAll(): void {
    if (disabled) return;
    const text = formatAskUserQuestionAnswer(buildAnswers());
    if (text.length === 0) return;
    onSubmit(text);
  }

  function toggleOption(qIndex: number, label: string): void {
    if (disabled) return;
    const question = input.questions[qIndex];
    if (!question) return;
    if (autoSend) {
      submitSingle(question.header, label);
      return;
    }
    const current = selections[qIndex] ?? [];
    if (question.multiSelect) {
      setSelection(qIndex, current.includes(label) ? current.filter((value) => value !== label) : [...current, label]);
    } else {
      setSelection(qIndex, current.includes(label) ? [] : [label]);
    }
  }

  function handleCustomKeydown(event: KeyboardEvent, qIndex: number): void {
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    if (disabled) return;
    const custom = customText[qIndex]?.trim() ?? "";
    if (autoSend) {
      const question = input.questions[qIndex];
      if (!question || custom.length === 0) return;
      submitSingle(question.header, custom);
      return;
    }
    if (canSubmit) submitAll();
  }
</script>

{#snippet submitAction()}
  <Btn variant="cta" onclick={submitAll} disabled={!canSubmit}>Submit answer</Btn>
{/snippet}

<ActionCard label="Question" actions={autoSend ? undefined : submitAction}>
  {#each input.questions as question, qIndex (`${question.header}:${qIndex}`)}
    <ChoiceField
      header={question.header}
      prompt={question.question}
      options={question.options.map((option) => ({ ...option, value: option.label }))}
      selected={selections[qIndex] ?? []}
      multiple={question.multiSelect}
      {disabled}
      ontoggle={(label) => toggleOption(qIndex, label)}
      custom={customText[qIndex] ?? ""}
      oncustom={(value) => setCustom(qIndex, value)}
      oncustomkeydown={(event) => handleCustomKeydown(event, qIndex)}
    />
  {/each}
</ActionCard>
