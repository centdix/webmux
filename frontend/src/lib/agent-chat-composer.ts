import { isPendingRequest, splitPermissionOptions } from "./agent-chat";
import type {
  AgentChatConfigOption,
  AgentChatElicitationField,
  AgentChatItem,
  AgentChatPermissionOption,
  AgentChatSnapshot,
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
export function groupConfigChoices(option: SelectOption): Array<{ group: string | null; choices: ConfigChoice[] }> {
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

const NAMED_BY_CHOICE = new Set(["model", "mode"]);

/** What a select's chip reads: the choice alone when it names itself (a model, a mode),
 *  else the option's name before it ("Thinking: Off"). */
export function chipLabel(option: SelectOption): { name: string | null; choice: string } {
  const choice = currentChoiceName(option);
  return { name: option.category !== null && NAMED_BY_CHOICE.has(option.category) ? null : option.name, choice };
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
