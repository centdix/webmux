import { describe, expect, it } from "vitest";
import { agentMessage, editToolCall, userMessage } from "../test-fixtures/agent-chat";
import { buildTimelineRows, formatElapsed, runningToolTitle } from "./agent-chat-timeline";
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
  it("folds every work group of a finished turn behind one row, keeping its messages", () => {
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
      "fold:t1(3)",
      "[thought:1 tool:2]@fold:t1",
      "agent:3",
      "[tool:4]@fold:t1",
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
      "fold:t1(1)",
      "[tool:1]@fold:t1",
      "agent:2",
      "user:t2",
      "[tool:4 tool:5]",
    ]);
  });

  it("gives a row the seq of its first item", () => {
    const rows = buildTimelineRows([userMessage(0, "a", "t1"), tool(1, "t1"), tool(2, "t1")], null);
    expect(rows.map((row) => row.seq)).toEqual([0, 1, 1]);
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
      { stacked: false, endsReply: false },
      { stacked: true, endsReply: false },
      { stacked: false, endsReply: false },
      { stacked: false, endsReply: true },
      { stacked: false, endsReply: false },
    ]);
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
