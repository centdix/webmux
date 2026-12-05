import { describe, expect, it } from "bun:test";
import type { AgentsUiConversationMessage } from "@webmux/api-contract";
import { buildMessageEvent, buildOutcomeEvent, endFromOutcome, formatNdjsonLine } from "./oneshot-events";

describe("endFromOutcome", () => {
  it("exits 0 when the agent finished after opening a PR", () => {
    expect(endFromOutcome({ kind: "agentFinished", agentStatus: "idle", prOpened: true })).toEqual({
      kind: "agentFinished",
      agentStatus: "idle",
      prOpened: true,
      exitCode: 0,
    });
  });

  it("exits 10 when the agent finished without a PR", () => {
    expect(endFromOutcome({ kind: "agentFinished", agentStatus: "stopped", prOpened: false }).exitCode).toBe(10);
  });

  it("exits 11 when the user took over and 12 when the session closed", () => {
    expect(endFromOutcome({ kind: "userTookOver" }).exitCode).toBe(11);
    expect(endFromOutcome({ kind: "sessionClosed" }).exitCode).toBe(12);
  });
});

describe("buildOutcomeEvent", () => {
  const pr = { number: 7, url: "https://github.com/o/r/pull/7", state: "open" as const };

  it("carries the exit code, the agent status and the PRs", () => {
    expect(
      buildOutcomeEvent(endFromOutcome({ kind: "agentFinished", agentStatus: "idle", prOpened: true }), [pr]),
    ).toEqual({
      type: "outcome",
      kind: "agentFinished",
      prOpened: true,
      prs: [pr],
      exitCode: 0,
      agentStatus: "idle",
    });
  });

  it("derives prOpened from the PRs when the end has no verdict, and keeps an error message", () => {
    expect(buildOutcomeEvent({ kind: "interrupted", exitCode: 130 }, [pr])).toEqual({
      type: "outcome",
      kind: "interrupted",
      prOpened: true,
      prs: [pr],
      exitCode: 130,
    });
    expect(buildOutcomeEvent({ kind: "error", exitCode: 1, message: "boom" }, [])).toEqual({
      type: "outcome",
      kind: "error",
      prOpened: false,
      prs: [],
      exitCode: 1,
      message: "boom",
    });
  });
});

describe("buildMessageEvent and formatNdjsonLine", () => {
  const message: AgentsUiConversationMessage = {
    id: "m1",
    turnId: "t1",
    order: 0,
    role: "assistant",
    text: "line one\nline two",
    status: "completed",
    createdAt: null,
    kind: "text",
  };

  it("builds a message event and prints it on a single line", () => {
    const line = formatNdjsonLine(buildMessageEvent(message));
    expect(line).toBe('{"type":"message","role":"assistant","kind":"text","text":"line one\\nline two"}');
    expect(line).not.toContain("\n");
  });
});
