import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentMessage, bashToolCall, subagentToolCall } from "../test-fixtures/agent-chat";
import AgentChatSubagent from "./AgentChatSubagent.svelte";
import type { SubagentLoad } from "./agent-chat";
import type { AgentChatItem } from "./types";

afterEach(() => cleanup());

function renderRow(
  item = subagentToolCall(1),
  steps: AgentChatItem[] | undefined = undefined,
  onexpand = vi.fn(),
  load: SubagentLoad | undefined = undefined,
): ReturnType<typeof render> {
  if (!item.subagent) throw new Error("not a subagent");
  return render(AgentChatSubagent, { props: { item, subagent: item.subagent, steps, load, onexpand } });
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

  it("shows a background subagent as running on its current step, not on its launch's result", () => {
    renderRow(
      subagentToolCall(1, {
        status: "completed",
        content: [{ type: "text", text: "Async agent launched successfully." }],
        subagent: { agentType: null, steps: 2, currentStep: "sleep 8", report: null, inBackground: true },
      }),
    );
    expect(screen.getByText("sleep 8")).toBeInTheDocument();
    expect(screen.queryByText("Async agent launched successfully.")).not.toBeInTheDocument();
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
      subagent: {
        agentType: "Explore",
        steps: 2,
        currentStep: null,
        report: "## Found it\n\nThe answer is 42.",
        inBackground: false,
      },
    });
    renderRow(done, [bashToolCall(0, "b1", "ls"), agentMessage(1, "Looking around")], onexpand);
    expect(screen.getByText("Found it")).toBeInTheDocument();

    await fireEvent.click(row());
    expect(screen.getByTestId("agent-chat-subagent-steps")).toBeInTheDocument();
    expect(screen.getByText("ls")).toBeInTheDocument();
    expect(screen.getByText("Looking around")).toBeInTheDocument();
    expect(screen.getByText("Result")).toBeInTheDocument();
    expect(screen.getByText("The answer is 42.")).toBeInTheDocument();
  });

  it("asks for its steps on every open even when the stream brought some, and not on close", async () => {
    const onexpand = vi.fn();
    renderRow(subagentToolCall(1), [bashToolCall(5, "b6", "pwd")], onexpand);
    await fireEvent.click(row());
    expect(onexpand).toHaveBeenCalledTimes(1);
    await fireEvent.click(row());
    expect(onexpand).toHaveBeenCalledTimes(1);
    await fireEvent.click(row());
    expect(onexpand).toHaveBeenCalledTimes(2);
  });

  it("announces the loading of its steps politely", async () => {
    renderRow(subagentToolCall(1), undefined, vi.fn(), "loading");
    await fireEvent.click(row());
    expect(screen.getByText("Loading steps...")).toHaveAttribute("aria-live", "polite");
  });

  it("offers a retry after a failed fetch, without fetching again on its own", async () => {
    const onexpand = vi.fn();
    const { rerender } = renderRow(subagentToolCall(1), undefined, onexpand, "loading");
    await fireEvent.click(row());
    expect(onexpand).toHaveBeenCalledTimes(1);
    await rerender({ load: "failed" });
    await rerender({ steps: [bashToolCall(0, "b1", "ls")] });
    expect(onexpand).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Couldn't load steps")).toBeInTheDocument();
    expect(screen.queryByText(/reloaded session/)).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onexpand).toHaveBeenCalledTimes(2);
  });

  it("says how many steps a truncated list leaves out", async () => {
    const item = subagentToolCall(1, {
      subagent: { agentType: null, steps: 250, currentStep: null, report: null, inBackground: false },
    });
    renderRow(
      item,
      [bashToolCall(50, "b51", "ls"), agentMessage(51, "hm"), bashToolCall(52, "b52", "pwd")],
      vi.fn(),
      "truncated",
    );
    await fireEvent.click(row());
    expect(screen.getByText("Showing the newest 2 of 250 steps")).toBeInTheDocument();
  });

  it("keeps the step list at its end as steps come, unless scrolled up", async () => {
    const first = [bashToolCall(0, "b1", "ls")];
    const { rerender } = renderRow(subagentToolCall(1), first, vi.fn(), "loaded");
    await fireEvent.click(row());
    const list = screen.getByTestId("agent-chat-subagent-steps");
    let scrollTop = 0;
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(list, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => (scrollTop = value),
    });
    await rerender({ steps: [...first, bashToolCall(1, "b2", "pwd")] });
    expect(scrollTop).toBe(1000);

    scrollTop = 100;
    await fireEvent.scroll(list);
    await rerender({ steps: [...first, bashToolCall(1, "b2", "pwd"), bashToolCall(2, "b3", "id")] });
    expect(scrollTop).toBe(100);

    scrollTop = 790;
    await fireEvent.scroll(list);
    await rerender({ steps: [...first, bashToolCall(3, "b4", "whoami")] });
    expect(scrollTop).toBe(1000);
  });

  it("falls back to the call's result when the subagent handed back no report", async () => {
    renderRow(
      subagentToolCall(1, {
        status: "failed",
        content: [{ type: "text", text: "Subagent crashed" }],
        subagent: { agentType: null, steps: 0, currentStep: null, report: null, inBackground: false },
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
