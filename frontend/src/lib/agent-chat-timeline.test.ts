import { describe, expect, it } from "vitest";
import { agentMessage, editToolCall, userMessage } from "../test-fixtures/agent-chat";
import { buildTimelineRows, formatElapsed, reuseRows, runningToolTitle } from "./agent-chat-timeline";
import type { AgentChatItem } from "./types";

function tool(seq: number, turnId: string, status: "completed" | "in_progress" = "completed"): AgentChatItem {
  return editToolCall(seq, { id: `tool:${seq}`, turnId, status, title: `Edit ${seq}` });
}

function thought(seq: number, turnId: string): AgentChatItem {
  return { id: `thought:${seq}`, seq, turnId, type: "thought", text: "hmm" };
}

function message(seq: number, turnId: string): AgentChatItem {
  return { ...agentMessage(seq, `msg ${seq}`), turnId };
}

function shape(items: AgentChatItem[], liveTurnId: string | null): string[] {
  return buildTimelineRows(items, liveTurnId).map((row) => {
    if (row.kind === "item") return row.key;
    if (row.kind === "fold") return `${row.key}(${row.steps})`;
    return `[${row.items.map((item) => item.id).join(" ")}]${row.fold ? `@${row.fold}` : ""}`;
  });
}

describe("buildTimelineRows", () => {
  it("folds each work group of a finished turn in place, between its messages", () => {
    const items = [
      userMessage(0, "go", "t1"),
      thought(1, "t1"),
      tool(2, "t1"),
      message(3, "t1"),
      tool(4, "t1"),
      message(5, "t1"),
    ];
    expect(shape(items, null)).toEqual([
      "user:t1",
      "fold:t1:tool:2(2)",
      "[thought:1 tool:2]@fold:t1:tool:2",
      "agent:3",
      "fold:t1:tool:4(1)",
      "[tool:4]@fold:t1:tool:4",
      "agent:5",
    ]);
  });

  it("leaves the running turn's work unfolded", () => {
    const items = [
      userMessage(0, "a", "t1"),
      tool(1, "t1"),
      message(2, "t1"),
      userMessage(3, "b", "t2"),
      tool(4, "t2"),
      tool(5, "t2", "in_progress"),
    ];
    expect(shape(items, "t2")).toEqual([
      "user:t1",
      "fold:t1:tool:1(1)",
      "[tool:1]@fold:t1:tool:1",
      "agent:2",
      "user:t2",
      "[tool:4 tool:5]",
    ]);
  });

  it("keeps a subagent working in the background out of its finished turn's fold until it reports", () => {
    const launch = (inBackground: boolean): AgentChatItem => ({
      ...editToolCall(2, { id: "tool:2", turnId: "t1", status: "completed", title: "Explore" }),
      subagent: { agentType: null, steps: 1, currentStep: inBackground ? "sleep 8" : null, report: null, inBackground },
    });
    const items = (inBackground: boolean): AgentChatItem[] => [
      userMessage(0, "go", "t1"),
      tool(1, "t1"),
      launch(inBackground),
      tool(3, "t1"),
      message(4, "t1"),
    ];
    expect(shape(items(true), null)).toEqual([
      "user:t1",
      "fold:t1:tool:1(1)",
      "[tool:1]@fold:t1:tool:1",
      "[tool:2]",
      "fold:t1:tool:3(1)",
      "[tool:3]@fold:t1:tool:3",
      "agent:4",
    ]);
    expect(shape(items(false), null)).toEqual([
      "user:t1",
      "fold:t1:tool:3(3)",
      "[tool:1 tool:2 tool:3]@fold:t1:tool:3",
      "agent:4",
    ]);
  });

  it("gives adjacent work of two finished turns a fold each", () => {
    expect(shape([tool(1, "t1"), tool(2, "t2")], null)).toEqual([
      "fold:t1:tool:1(1)",
      "[tool:1]@fold:t1:tool:1",
      "fold:t2:tool:2(1)",
      "[tool:2]@fold:t2:tool:2",
    ]);
  });

  it("keeps a fold's key when older history grows its group at the front", () => {
    const page = [tool(3, "t1"), message(4, "t1")];
    expect(shape(page, null)[0]).toBe("fold:t1:tool:3(1)");
    expect(shape([userMessage(0, "go", "t1"), thought(1, "t1"), tool(2, "t1"), ...page], null)[1]).toBe(
      "fold:t1:tool:3(3)",
    );
  });

  it("places messages among their neighbours, work aside", () => {
    const items = [
      userMessage(0, "a", "t1"),
      userMessage(1, "b", "t2"),
      message(2, "t2"),
      tool(3, "t2"),
      message(4, "t2"),
      userMessage(5, "c", "t3"),
    ];
    const places = buildTimelineRows(items, null).flatMap((row) => (row.kind === "item" ? [row.place] : []));
    expect(places).toEqual([
      { stacked: false, replyText: null },
      { stacked: true, replyText: null },
      { stacked: false, replyText: null },
      { stacked: false, replyText: "msg 2\n\nmsg 4" },
      { stacked: false, replyText: null },
    ]);
  });
});

describe("reuseRows", () => {
  it("keeps the object of every row whose items did not change", () => {
    const items = [userMessage(0, "a", "t1"), tool(1, "t1"), message(2, "t1"), tool(3, "t1", "in_progress")];
    const before = reuseRows([], buildTimelineRows(items, "t1"));
    const streamed = [...items.slice(0, 3), tool(3, "t1")];
    const after = reuseRows(before, buildTimelineRows(streamed, "t1"));
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).toBe(before[2]);
    expect(after[3]).not.toBe(before[3]);
  });

  it("renews a row whose place changed", () => {
    const items = [userMessage(0, "a", "t1"), message(1, "t1")];
    const before = reuseRows([], buildTimelineRows(items, "t1"));
    const after = reuseRows(before, buildTimelineRows([...items, message(2, "t1")], "t1"));
    expect(after[1]).not.toBe(before[1]);
    expect(after[1]?.kind === "item" && after[1].place.replyText).toBeNull();
  });
});

describe("runningToolTitle", () => {
  it("is the last tool call still in flight", () => {
    expect(runningToolTitle([tool(1, "t1", "in_progress"), tool(2, "t1")])).toBe("Edit 1");
    expect(runningToolTitle([tool(1, "t1"), message(2, "t1")])).toBeNull();
  });
});

describe("formatElapsed", () => {
  it("formats minutes and seconds, then hours", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(42_900)).toBe("0:42");
    expect(formatElapsed(725_000)).toBe("12:05");
    expect(formatElapsed(3_723_000)).toBe("1:02:03");
    expect(formatElapsed(-5)).toBe("0:00");
  });
});
