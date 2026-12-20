import { cleanup, render, screen } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, describe, expect, it } from "vitest";
import { editToolCall, userMessage } from "../test-fixtures/agent-chat";
import AgentChatTimeline from "./AgentChatTimeline.svelte";
import { buildTimelineRows, type ItemPlace } from "./agent-chat-timeline";
import type { AgentChatItem } from "./types";

afterEach(() => cleanup());

const item = createRawSnippet((item: () => AgentChatItem, _place: () => ItemPlace) => ({
  render: () => `<span data-testid="${item().id}"></span>`,
}));

function steppingIn(id: string): boolean {
  return screen.getByTestId(id).parentElement?.classList.contains("animate-step-in") ?? false;
}

describe("AgentChatTimeline", () => {
  it("animates only the items that arrive after the chat loaded, even within a trailing work group", async () => {
    const items: AgentChatItem[] = [
      userMessage(0, "go", "turn-1"),
      editToolCall(1, { id: "tool:1", status: "completed" }),
      editToolCall(2, { id: "tool:2", status: "completed" }),
      editToolCall(3, { id: "tool:3", status: "in_progress" }),
    ];
    const { rerender } = render(AgentChatTimeline, {
      props: { rows: buildTimelineRows(items, "turn-1"), epoch: "e1", item },
    });
    expect(["user:turn-1", "tool:1", "tool:2", "tool:3"].map(steppingIn)).toEqual([false, false, false, false]);

    const more = [...items, editToolCall(4, { id: "tool:4", status: "in_progress" })];
    await rerender({ rows: buildTimelineRows(more, "turn-1"), epoch: "e1", item });
    expect(steppingIn("tool:3")).toBe(false);
    expect(steppingIn("tool:4")).toBe(true);
  });
});
