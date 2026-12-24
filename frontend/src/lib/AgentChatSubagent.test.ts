import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentMessage, bashToolCall, subagent } from "../test-fixtures/agent-chat";
import AgentChatSubagent from "./AgentChatSubagent.svelte";
import type { SubagentLoad } from "./agent-chat";
import type { AgentChatItem } from "./types";

afterEach(() => cleanup());

const nested = createRawSnippet<[AgentChatItem]>((step) => ({ render: () => `<div>nested ${step().id}</div>` }));

function renderRow(
  item = subagent(1),
  steps: AgentChatItem[] | undefined = undefined,
  onexpand = vi.fn(),
  load: SubagentLoad | undefined = undefined,
): ReturnType<typeof render> {
  return render(AgentChatSubagent, { props: { item, steps, load, onexpand, nested } });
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
    renderRow(subagent(1), undefined, onexpand);
    expect(onexpand).not.toHaveBeenCalled();
    await fireEvent.click(row());
    expect(onexpand).toHaveBeenCalledTimes(1);
    expect(screen.getByText("No steps yet.")).toBeInTheDocument();
  });

  it("opens on its steps, rendered as tool calls, and on its report", async () => {
    const onexpand = vi.fn();
    const report = "## Found it\n\nThe answer is 42.";
    const done = subagent(1, { status: "completed", report });
    renderRow(
      done,
      [bashToolCall(0, "b1", "ls"), agentMessage(1, "Looking around"), agentMessage(2, report)],
      onexpand,
    );
    expect(screen.getByText("Found it")).toBeInTheDocument();

    await fireEvent.click(row());
    expect(screen.getByTestId("agent-chat-subagent-steps")).toBeInTheDocument();
    expect(screen.getByText("ls")).toBeInTheDocument();
    expect(screen.getByText("Looking around")).toBeInTheDocument();
    expect(screen.getByText("Result")).toBeInTheDocument();
    // Its last message is its report: shown once.
    expect(screen.getAllByText("The answer is 42.")).toHaveLength(1);
  });

  it("asks for its steps on every open even when the stream brought some, and not on close", async () => {
    const onexpand = vi.fn();
    renderRow(subagent(1), [bashToolCall(5, "b6", "pwd")], onexpand);
    await fireEvent.click(row());
    expect(onexpand).toHaveBeenCalledTimes(1);
    await fireEvent.click(row());
    expect(onexpand).toHaveBeenCalledTimes(1);
    await fireEvent.click(row());
    expect(onexpand).toHaveBeenCalledTimes(2);
  });

  it("announces the loading of its steps politely", async () => {
    renderRow(subagent(1), undefined, vi.fn(), "loading");
    await fireEvent.click(row());
    expect(screen.getByText("Loading steps...")).toHaveAttribute("aria-live", "polite");
  });

  it("offers a retry after a failed fetch, without fetching again on its own", async () => {
    const onexpand = vi.fn();
    const { rerender } = renderRow(subagent(1), undefined, onexpand, "loading");
    await fireEvent.click(row());
    expect(onexpand).toHaveBeenCalledTimes(1);
    await rerender({ load: "failed" });
    await rerender({ steps: [bashToolCall(0, "b1", "ls")] });
    expect(onexpand).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Couldn't load steps")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onexpand).toHaveBeenCalledTimes(2);
  });

  it("says how many steps a truncated list leaves out", async () => {
    const item = subagent(1, { steps: 250 });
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
    const { rerender } = renderRow(subagent(1), first, vi.fn(), "loaded");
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

  it("shows why it failed, and a subagent of its own among its steps", async () => {
    const item = subagent(1, { status: "failed", steps: 1, report: "Subagent crashed" });
    renderRow(item, [subagent(0, { id: "subagent:inner" })]);
    expect(screen.getByText("Subagent crashed")).toBeInTheDocument();
    await fireEvent.click(row());
    expect(screen.getByText("nested subagent:inner")).toBeInTheDocument();
    expect(screen.getAllByText("Subagent crashed")).toHaveLength(1);
  });
});
