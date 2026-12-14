import { describe, expect, it } from "vitest";
import {
  agentMessage,
  chatSession,
  chatSnapshot,
  colourQuestion,
  editPermission,
  planApproval,
} from "../test-fixtures/agent-chat";
import {
  chipLabel,
  currentChoiceName,
  elicitationAnswerText,
  elicitationShortcutTargets,
  groupConfigChoices,
  permissionActions,
  permissionOutcome,
  shortcutDigit,
  shortcutHint,
  splitConfigOptions,
  splitPendingRequests,
  usageSummary,
} from "./agent-chat-composer";
import type { AgentChatConfigOption } from "./types";

function selectOption(): Extract<AgentChatConfigOption, { type: "select" }> {
  const option = chatSession().configOptions.find((entry) => entry.id === "model");
  if (option?.type !== "select") throw new Error("fixture has no model select");
  return option;
}

describe("splitPendingRequests", () => {
  it("docks every pending request and keeps only settled ones in the transcript", () => {
    const old = colourQuestion(3);
    const inPage = editPermission(61);
    const settled = editPermission(62, { id: "perm:3", status: "selected", selectedOptionId: "allow" });
    const state = chatSnapshot({
      items: [agentMessage(60, "x"), inPage, settled],
      hasMore: true,
      pending: [old, inPage],
    });
    const { transcript, pending } = splitPendingRequests(state);
    expect(transcript.map((item) => item.id)).toEqual(["agent:60", "perm:3"]);
    expect(pending.map((item) => item.id)).toEqual(["elicit:0", "perm:2"]);
  });
});

describe("config choices", () => {
  it("groups consecutive choices of a group, keeping the adapter's order", () => {
    const option = selectOption();
    option.options = [
      { value: "a", name: "A", description: null, group: "Fast" },
      { value: "b", name: "B", description: null, group: "Fast" },
      { value: "c", name: "C", description: null, group: "Smart" },
    ];
    expect(groupConfigChoices(option).map((group) => [group.group, group.choices.length])).toEqual([
      ["Fast", 2],
      ["Smart", 1],
    ]);
  });

  it("names the current choice, falling back to its raw value", () => {
    const option = selectOption();
    expect(currentChoiceName(option)).toBe("Opus 5.5");
    expect(currentChoiceName({ ...option, currentValue: "haiku" })).toBe("haiku");
  });

  it("labels a chip with its choice alone for a model, else with the option's name", () => {
    const option = selectOption();
    expect(chipLabel({ ...option, category: "model" })).toEqual({ name: null, choice: "Opus 5.5" });
    const thinking = {
      ...option,
      name: "Thinking",
      category: "thought_level",
      currentValue: "off",
      options: [{ value: "off", name: "Off", description: null, group: null }],
    };
    expect(chipLabel(thinking)).toEqual({ name: "Thinking", choice: "Off" });
    expect(chipLabel({ ...thinking, category: null })).toEqual({ name: "Thinking", choice: "Off" });
  });
});

describe("splitConfigOptions", () => {
  it("shows the model and effort as chips, hides the mode and agent, and puts the rest under More", () => {
    const option = selectOption();
    const toggle = { type: "boolean", description: null, currentValue: false } as const;
    const options: AgentChatConfigOption[] = [
      { ...option, id: "model", category: "model" },
      { ...option, id: "effort", category: "thought_level" },
      { ...toggle, id: "fast", name: "Fast mode", category: "speed" },
      { ...toggle, id: "ultracode", name: "Ultracode", category: "model_config" },
      { ...option, id: "mode", category: "mode" },
      { ...option, id: "agent", category: null },
      { ...option, id: "collaboration_mode", category: null },
    ];
    const { chips, more } = splitConfigOptions(options);
    expect(chips.map((entry) => entry.id)).toEqual(["model", "effort"]);
    expect(more.map((entry) => entry.id)).toEqual(["fast", "ultracode", "collaboration_mode"]);
  });
});

describe("permissionActions", () => {
  it("puts the once options up front and the rest as secondary", () => {
    const { reject, allow, more } = permissionActions(editPermission(1).options);
    expect(reject?.optionId).toBe("reject");
    expect(allow?.optionId).toBe("allow");
    expect(more.map((option) => option.optionId)).toEqual(["allow_always"]);
  });

  it("has no refusal when the agent offers none", () => {
    const { reject, allow, more } = permissionActions([{ optionId: "ok", name: "Ok", kind: "allow_always" }]);
    expect(reject).toBeNull();
    expect(allow?.optionId).toBe("ok");
    expect(more).toEqual([]);
  });
});

describe("request records", () => {
  it("names a permission's outcome from the option chosen", () => {
    expect(permissionOutcome(editPermission(1))).toBeNull();
    expect(permissionOutcome(editPermission(1, { status: "selected", selectedOptionId: "allow" }))).toEqual({
      label: "Allowed",
      allowed: true,
    });
    expect(permissionOutcome(planApproval(1, { status: "selected", selectedOptionId: "reject" }))).toEqual({
      label: "Rejected",
      allowed: false,
    });
    expect(permissionOutcome(editPermission(1, { status: "cancelled" }))?.label).toBe("Cancelled");
  });

  it("joins a question's recorded answer", () => {
    const item = colourQuestion(1, { status: "accepted", answer: { question_0: "Blue", question_0_custom: "navy" } });
    expect(elicitationAnswerText(item)).toBe("Blue, navy");
    expect(elicitationAnswerText(colourQuestion(1, { status: "declined" }))).toBe("");
    const confirmed = colourQuestion(1, { status: "accepted", answer: { ok: true, skip: false, count: 3 } });
    expect(elicitationAnswerText(confirmed)).toBe("Yes, No, 3");
  });
});

describe("shortcuts", () => {
  it("numbers the options to pick across fields, skipping typed ones", () => {
    expect(elicitationShortcutTargets(colourQuestion(1).fields)).toEqual([
      { fieldKey: "question_0", value: "Red" },
      { fieldKey: "question_0", value: "Blue" },
    ]);
  });

  it("reads ⌘digit on a Mac and Ctrl+digit elsewhere", () => {
    const press = { key: "2", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    expect(shortcutDigit({ ...press, metaKey: true }, true)).toBe(2);
    expect(shortcutDigit({ ...press, ctrlKey: true }, true)).toBeNull();
    expect(shortcutDigit({ ...press, ctrlKey: true }, false)).toBe(2);
    expect(shortcutDigit({ ...press, ctrlKey: true, shiftKey: true }, false)).toBeNull();
    expect(shortcutDigit({ ...press, key: "0", ctrlKey: true }, false)).toBeNull();
    expect(shortcutHint(3, true)).toBe("⌘3");
    expect(shortcutHint(3, false)).toBe("Ctrl 3");
  });
});

describe("usage", () => {
  it("shows the context filled and the session cost", () => {
    expect(usageSummary({ used: 84_000, size: 200_000, costUsd: 1.234 })).toEqual({
      context: "42%/200k",
      level: "normal",
      cost: "$1.23",
      title: "Context: 84k of 200k tokens",
    });
  });

  it("shows the context alone when the adapter reports no cost", () => {
    expect(usageSummary({ used: 150_000, size: 200_000, costUsd: null }).cost).toBeNull();
  });

  it("warns as the context fills up", () => {
    expect(usageSummary({ used: 150_000, size: 200_000, costUsd: null }).level).toBe("warning");
    expect(usageSummary({ used: 950_000, size: 1_000_000, costUsd: null })).toMatchObject({
      context: "95%/1.0M",
      level: "danger",
    });
  });
});
