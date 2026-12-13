import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  colourQuestion,
  editPermission,
  editToolCall,
  planApproval,
  unknownToolCall,
} from "../test-fixtures/agent-chat";
import AgentChatElicitationCard from "./AgentChatElicitationCard.svelte";
import AgentChatInterruptedCard from "./AgentChatInterruptedCard.svelte";
import AgentChatPermissionCard from "./AgentChatPermissionCard.svelte";
import AgentChatToolCall from "./AgentChatToolCall.svelte";

afterEach(() => cleanup());

describe("AgentChatToolCall", () => {
  it("is one line that unfolds its details on click", async () => {
    render(AgentChatToolCall, { props: { item: editToolCall(2) } });
    const row = screen.getByRole("button", { name: "Edit math.ts" });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("+ export function mul(a: number, b: number) {")).not.toBeInTheDocument();
    await fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("+ export function mul(a: number, b: number) {")).toBeInTheDocument();
  });

  it("stays open when the call updates after the user expanded it", async () => {
    const { rerender } = render(AgentChatToolCall, { props: { item: editToolCall(2, { status: "in_progress" }) } });
    const row = screen.getByRole("button", { name: "Edit math.ts" });
    await fireEvent.click(row);
    await rerender({ item: editToolCall(2, { status: "completed" }) });
    expect(row).toHaveAttribute("aria-expanded", "true");
  });

  it("shows an unknown tool's raw input and output", async () => {
    render(AgentChatToolCall, { props: { item: unknownToolCall(3) } });
    await fireEvent.click(screen.getByRole("button", { name: "mcp__linear__get_issue" }));
    expect(screen.getByText("Input")).toBeInTheDocument();
    expect(screen.getByText(/"issueId": "ENG-42"/)).toBeInTheDocument();
    expect(screen.getByText("Output")).toBeInTheDocument();
    expect(screen.getByText("Issue ENG-42: Fix the login form")).toBeInTheDocument();
  });

  it("shows an edit as a diff instead of its raw input", async () => {
    render(AgentChatToolCall, { props: { item: editToolCall(2) } });
    await fireEvent.click(screen.getByRole("button", { name: "Edit math.ts" }));
    expect(screen.queryByText("Input")).not.toBeInTheDocument();
    expect(screen.getByText("+ export function mul(a: number, b: number) {")).toBeInTheDocument();
  });

  it("caps a huge diff instead of rendering every line", async () => {
    const newText = Array.from({ length: 5_000 }, (_, index) => `line ${index}`).join("\n");
    const { container } = render(AgentChatToolCall, {
      props: { item: editToolCall(2, { content: [{ type: "diff", path: "big.txt", oldText: null, newText }] }) },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Edit math.ts" }));
    expect(container.querySelectorAll("[data-diff-line]").length).toBeLessThanOrEqual(2_000);
    expect(screen.getByText("3000 more lines not shown")).toBeInTheDocument();
  });

  it("shows shell output with its exit code", () => {
    render(AgentChatToolCall, {
      props: {
        item: editToolCall(2, {
          kind: "execute",
          name: null,
          title: "bun test",
          status: "failed",
          content: [{ type: "terminal", terminalId: "t1", output: "1 failing", exitCode: 1, signal: null }],
        }),
      },
    });
    expect(screen.getByRole("button", { name: "bun test" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("1 failing")).toBeInTheDocument();
    expect(screen.getByText("exit 1")).toBeInTheDocument();
  });
});

describe("AgentChatPermissionCard", () => {
  it("answers with the option picked", async () => {
    const onanswer = vi.fn();
    render(AgentChatPermissionCard, { props: { item: editPermission(4), onanswer, oncancelturn: vi.fn() } });
    expect(screen.getByText("Permission")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Always Allow" }));
    expect(onanswer).toHaveBeenCalledWith("allow_always");
    await fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(onanswer).toHaveBeenLastCalledWith("reject");
  });

  it("refuses by stopping the turn when the agent offers no reject option", async () => {
    const oncancelturn = vi.fn();
    const item = editPermission(4, { options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] });
    render(AgentChatPermissionCard, { props: { item, onanswer: vi.fn(), oncancelturn } });
    await fireEvent.click(screen.getByRole("button", { name: "Refuse" }));
    expect(oncancelturn).toHaveBeenCalled();
  });

  it("renders a switch_mode request as a plan approval with its plan", async () => {
    const onanswer = vi.fn();
    render(AgentChatPermissionCard, { props: { item: planApproval(5), onanswer, oncancelturn: vi.fn() } });
    expect(screen.getByText("Plan approval")).toBeInTheDocument();
    expect(screen.getByText("mul(a, b)")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "No, keep planning" }));
    expect(onanswer).toHaveBeenCalledWith("reject");
  });

  it("shrinks to a one-line record once settled", () => {
    const item = editPermission(4, { status: "selected", selectedOptionId: "allow" });
    render(AgentChatPermissionCard, { props: { item, onanswer: vi.fn(), oncancelturn: vi.fn() } });
    expect(screen.getByText("Allowed")).toBeInTheDocument();
    expect(screen.getByText("Edit math.ts")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reject" })).not.toBeInTheDocument();
  });
});

describe("AgentChatElicitationCard", () => {
  it("submits the picked option and the optional note", async () => {
    const onanswer = vi.fn();
    render(AgentChatElicitationCard, { props: { item: colourQuestion(6), onanswer } });
    const submit = screen.getByRole("button", { name: "Submit answer" });
    expect(submit).toBeDisabled();

    await fireEvent.click(screen.getByRole("radio", { name: /Blue/ }));
    await fireEvent.input(screen.getByPlaceholderText("Answer (optional)"), { target: { value: "navy" } });
    await fireEvent.click(submit);
    expect(onanswer).toHaveBeenCalledWith({
      action: "accept",
      content: { question_0: "Blue", question_0_custom: "navy" },
    });
  });

  it("can always be declined", async () => {
    const onanswer = vi.fn();
    render(AgentChatElicitationCard, { props: { item: colourQuestion(6), onanswer } });
    await fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(onanswer).toHaveBeenCalledWith({ action: "decline" });
  });

  it("picks options with Ctrl+digit pressed inside its shortcut scope", async () => {
    const onanswer = vi.fn();
    const scope = document.createElement("div");
    document.body.append(scope);
    render(AgentChatElicitationCard, { props: { item: colourQuestion(6), onanswer, shortcutScope: scope } });
    expect(screen.getByText("Ctrl 2")).toBeInTheDocument();
    await fireEvent.keyDown(scope, { key: "2", ctrlKey: true });
    expect(screen.getByRole("radio", { name: /Blue/ })).toHaveAttribute("aria-checked", "true");
    await fireEvent.keyDown(scope, { key: "1", ctrlKey: true, repeat: true });
    expect(screen.getByRole("radio", { name: /Red/ })).toHaveAttribute("aria-checked", "false");
    await fireEvent.keyDown(document.body, { key: "1", ctrlKey: true });
    expect(screen.getByRole("radio", { name: /Red/ })).toHaveAttribute("aria-checked", "false");
    await fireEvent.keyDown(scope, { key: "1", ctrlKey: true });
    expect(screen.getByRole("radio", { name: /Red/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: /Blue/ })).toHaveAttribute("aria-checked", "false");
    scope.remove();
    await fireEvent.click(screen.getByRole("button", { name: "Submit answer" }));
    expect(onanswer).toHaveBeenCalledWith({ action: "accept", content: { question_0: "Red" } });
  });

  it("shrinks to a one-line record with the answer once answered", () => {
    const item = colourQuestion(6, { status: "accepted", answer: { question_0: "Red" } });
    render(AgentChatElicitationCard, { props: { item, onanswer: vi.fn() } });
    expect(screen.getByText("Answered")).toBeInTheDocument();
    expect(screen.getByText("Red")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Decline" })).not.toBeInTheDocument();
  });

  it("shows no shortcut hints without a shortcut scope", () => {
    render(AgentChatElicitationCard, { props: { item: colourQuestion(6), onanswer: vi.fn() } });
    expect(screen.queryByText("Ctrl 1")).not.toBeInTheDocument();
  });
});

describe("AgentChatInterruptedCard", () => {
  it("continues with a click, unless a turn is running", async () => {
    const oncontinue = vi.fn();
    const { rerender } = render(AgentChatInterruptedCard, { props: { oncontinue } });
    expect(screen.getByText("Turn interrupted")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(oncontinue).toHaveBeenCalledTimes(1);
    await rerender({ oncontinue, disabled: true });
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });
});
