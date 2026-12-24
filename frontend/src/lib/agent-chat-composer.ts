import { isPendingRequest, splitPermissionOptions } from "./agent-chat";
import type {
  AgentChatConfigOption,
  AgentChatElicitationField,
  AgentChatItem,
  AgentChatPermissionOption,
  AgentChatSnapshot,
  AgentChatUsage,
} from "./types";

type SelectOption = Extract<AgentChatConfigOption, { type: "select" }>;
type ConfigChoice = SelectOption["options"][number];
type PermissionRequest = Extract<AgentChatItem, { type: "permission_request" }>;
type ElicitationRequest = Extract<AgentChatItem, { type: "elicitation" }>;

/** The transcript keeps settled requests only: every pending one (even from before the loaded
 *  page) docks on the composer instead, oldest first. */
export function splitPendingRequests(state: AgentChatSnapshot): {
  transcript: AgentChatItem[];
  pending: AgentChatItem[];
} {
  return { transcript: state.items.filter((item) => !isPendingRequest(item)), pending: state.pending };
}

/** A select option's choices in their groups, in the order the adapter lists them. */
export function groupConfigChoices(
  option: Pick<SelectOption, "options">,
): Array<{ group: string | null; choices: ConfigChoice[] }> {
  const groups: Array<{ group: string | null; choices: ConfigChoice[] }> = [];
  for (const choice of option.options) {
    const last = groups.at(-1);
    if (last && last.group === choice.group) last.choices.push(choice);
    else groups.push({ group: choice.group, choices: [choice] });
  }
  return groups;
}

/** The name a chip shows for a select option: its current choice's. */
export function currentChoiceName(option: SelectOption): string {
  return option.options.find((choice) => choice.value === option.currentValue)?.name ?? option.currentValue;
}

const CHIP_CATEGORIES = new Set(["model", "thought_level"]);

/** Where each setting the adapter advertises goes: the model and effort as chips, the rest
 *  (fast mode, ultracode...) under the "More options" menu. The permission mode and the agent
 *  persona are not offered. */
export function splitConfigOptions(options: AgentChatConfigOption[]): {
  chips: AgentChatConfigOption[];
  more: AgentChatConfigOption[];
} {
  const shown = options.filter((option) => option.category !== "mode" && option.id !== "agent");
  return {
    chips: shown.filter((option) => option.category !== null && CHIP_CATEGORIES.has(option.category)),
    more: shown.filter((option) => option.category === null || !CHIP_CATEGORIES.has(option.category)),
  };
}

/** What a select's chip reads: the choice alone for a model, else the option's name before
 *  it ("Effort: High"). */
export function chipLabel(option: SelectOption): { name: string | null; choice: string } {
  const choice = currentChoiceName(option);
  return { name: option.category === "model" ? null : option.name, choice };
}

/** A permission's buttons: one refusal and one approval up front (the "once" kinds when
 *  offered), the other options as secondary buttons. */
export function permissionActions(options: AgentChatPermissionOption[]): {
  reject: AgentChatPermissionOption | null;
  allow: AgentChatPermissionOption | null;
  more: AgentChatPermissionOption[];
} {
  const { allow, reject } = splitPermissionOptions(options);
  const primaryReject = reject.find((option) => option.kind === "reject_once") ?? reject[0] ?? null;
  const primaryAllow = allow.find((option) => option.kind === "allow_once") ?? allow[0] ?? null;
  const more = [...reject, ...allow].filter((option) => option !== primaryReject && option !== primaryAllow);
  return { reject: primaryReject, allow: primaryAllow, more };
}

const permissionOutcomes = {
  allow_once: "Allowed",
  allow_always: "Always allowed",
  reject_once: "Rejected",
  reject_always: "Always rejected",
};

/** How a settled permission ended, for its one-line record; null while pending. */
export function permissionOutcome(item: PermissionRequest): { label: string; allowed: boolean } | null {
  if (item.status === "pending") return null;
  if (item.status === "cancelled") return { label: "Cancelled", allowed: false };
  const chosen = item.options.find((option) => option.optionId === item.selectedOptionId);
  if (!chosen) return { label: "Answered", allowed: false };
  return { label: permissionOutcomes[chosen.kind], allowed: chosen.kind.startsWith("allow") };
}

/** A settled question's recorded answer as one line. */
export function elicitationAnswerText(item: ElicitationRequest): string {
  return Object.values(item.answer ?? {})
    .flat()
    .map((value) => (typeof value === "boolean" ? (value ? "Yes" : "No") : String(value)))
    .filter((value) => value !== "")
    .join(", ");
}

/** The field is answered by typing rather than picking. */
export function elicitationTakesText(field: AgentChatElicitationField): boolean {
  return field.kind === "number" || field.kind === "integer" || (field.kind === "string" && field.options.length === 0);
}

/** The options a field offers to pick (none when it takes text). */
export function elicitationFieldOptions(
  field: AgentChatElicitationField,
): Array<{ value: string; label: string; description: string | null }> {
  if (elicitationTakesText(field)) return [];
  if (field.kind === "boolean") {
    return [
      { value: "true", label: "Yes", description: null },
      { value: "false", label: "No", description: null },
    ];
  }
  return field.options.map((option) => ({ value: option.value, label: option.title, description: option.description }));
}

const MAX_SHORTCUTS = 9;

/** What ⌘1…⌘9 pick in a question form: its options across fields, numbered in order. */
export function elicitationShortcutTargets(
  fields: AgentChatElicitationField[],
): Array<{ fieldKey: string; value: string }> {
  return fields
    .flatMap((field) => elicitationFieldOptions(field).map((option) => ({ fieldKey: field.key, value: option.value })))
    .slice(0, MAX_SHORTCUTS);
}

/** The digit of a ⌘1…⌘9 (Ctrl elsewhere) press, or null for any other key. */
export function shortcutDigit(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  mac: boolean,
): number | null {
  const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!modifier || event.altKey || event.shiftKey || !/^[1-9]$/.test(event.key)) return null;
  return Number(event.key);
}

export function shortcutHint(digit: number, mac: boolean): string {
  return mac ? `⌘${digit}` : `Ctrl ${digit}`;
}

/** Unsent composer text by chat, kept while the page lives: the composer remounts on every
 *  switch to another worktree. */
const composerDrafts = new Map<string, string>();

export function loadComposerDraft(key: string): string {
  return composerDrafts.get(key) ?? "";
}

export function saveComposerDraft(key: string, text: string): void {
  if (text) composerDrafts.set(key, text);
  else composerDrafts.delete(key);
}

function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

/** The composer's usage readout: context filled out of the window ("42%/200k", warning past 70%,
 *  danger past 90%) and the session cost when the adapter reports one. */
export function usageSummary(usage: AgentChatUsage): {
  context: string;
  level: "normal" | "warning" | "danger";
  cost: string | null;
  title: string;
} {
  const percent = (usage.used / usage.size) * 100;
  return {
    context: `${Math.round(percent)}%/${formatTokens(usage.size)}`,
    level: percent > 90 ? "danger" : percent > 70 ? "warning" : "normal",
    cost: usage.costUsd === null ? null : `$${usage.costUsd.toFixed(2)}`,
    title: `Context: ${formatTokens(usage.used)} of ${formatTokens(usage.size)} tokens`,
  };
}
