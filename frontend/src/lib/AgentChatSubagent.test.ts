import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentMessage, bashToolCall, subagentToolCall } from "../test-fixtures/agent-chat";
import AgentChatSubagent from "./AgentChatSubagent.svelte";
import type { AgentChatItem } from "./types";

afterEach(() => cleanup());

function renderRow(
  item = subagentToolCall(1),
  steps: AgentChatItem[] | undefined = undefined,
  onexpand = vi.fn(),
): ReturnType<typeof render> {
  if (!item.subagent) throw new Error("not a subagent");
  return render(AgentChatSubagent, { props: { item, subagent: item.subagent, steps, loading: false, onexpand } });
}

function row(): HTMLElement {
  return screen.getAllByRole("button")[0] as HTMLElement;
}

describe("AgentChatSubagent", () => {
  it("shows a running subagent as one row with its type, step count and current step, steps folded", () => {
    renderRow();
    expect(screen.getByText("Inspect repo")).toBeInTheDocument();
    expect(screen.getByText("general-purpose · 2 steps")).toBeInTheDocument();
    expect(screen.getByText("wc -l README.md")).toBeInTheDocument();
    expect(screen.queryByTestId("agent-chat-subagent-steps")).not.toBeInTheDocument();
    expect(row()).toHaveAttribute("aria-expanded", "false");
  });

  it("asks for its steps when opened without them", async () => {
    const onexpand = vi.fn();
    renderRow(subagentToolCall(1), undefined, onexpand);
    expect(onexpand).not.toHaveBeenCalled();
    await fireEvent.click(row());
    expect(onexpand).toHaveBeenCalledTimes(1);
    expect(screen.getByText("No steps yet.")).toBeInTheDocument();
  });

  it("opens on its steps, rendered as tool calls, and on the report it handed back", async () => {
    const onexpand = vi.fn();
    const done = subagentToolCall(1, {
      status: "completed",
      subagent: { agentType: "Explore", steps: 2, currentStep: null, report: "## Found it\n\nThe answer is 42." },
    });
    renderRow(done, [bashToolCall(0, "b1", "ls"), agentMessage(1, "Looking around")], onexpand);
    expect(screen.getByText("Found it")).toBeInTheDocument();

    await fireEvent.click(row());
    expect(onexpand).not.toHaveBeenCalled();
    expect(screen.getByTestId("agent-chat-subagent-steps")).toBeInTheDocument();
    expect(screen.getByText("ls")).toBeInTheDocument();
    expect(screen.getByText("Looking around")).toBeInTheDocument();
    expect(screen.getByText("Result")).toBeInTheDocument();
    expect(screen.getByText("The answer is 42.")).toBeInTheDocument();
  });

  it("falls back to the call's result when the subagent handed back no report", async () => {
    renderRow(
      subagentToolCall(1, {
        status: "failed",
        content: [{ type: "text", text: "Subagent crashed" }],
        subagent: { agentType: null, steps: 0, currentStep: null, report: null },
      }),
      [],
    );
    expect(screen.getByText("Subagent crashed")).toBeInTheDocument();
    expect(screen.queryByText(/steps?$/)).not.toBeInTheDocument();
    await fireEvent.click(row());
    expect(screen.getByText("Result")).toBeInTheDocument();
    expect(screen.getAllByText("Subagent crashed")).toHaveLength(1);
    expect(screen.getByText(/a reloaded session does not bring back/)).toBeInTheDocument();
  });
});
