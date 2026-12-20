import { describe, expect, it } from "bun:test";
import { AgentChatEventSchema, AgentChatItemSchema, AgentChatSubagentQuerySchema } from "./agent-chat";

const launch = {
  id: "tool:agent-1",
  seq: 1,
  turnId: "t1",
  type: "tool_call",
  toolCallId: "agent-1",
  name: "Agent",
  title: "Inspect repo",
  kind: "think",
  status: "in_progress",
  content: [],
  locations: [],
  rawInput: { description: "Inspect repo" },
  rawOutput: undefined,
  subagent: { agentType: "general-purpose", steps: 2, currentStep: "ls", report: null, inBackground: false },
};

describe("agent chat subagents", () => {
  it("parses a tool call that launched a subagent, and requires the field on every tool call", () => {
    expect(AgentChatItemSchema.parse(launch)).toMatchObject({ subagent: { steps: 2, currentStep: "ls" } });
    expect(AgentChatItemSchema.safeParse({ ...launch, subagent: null }).success).toBe(true);
    const { subagent: _omitted, ...withoutSubagent } = launch;
    expect(AgentChatItemSchema.safeParse(withoutSubagent).success).toBe(false);
  });

  it("parses the subagent stream events", () => {
    const step = { ...launch, id: "tool:bash-1", seq: 0, toolCallId: "bash-1", name: "Bash", subagent: null };
    expect(
      AgentChatEventSchema.parse({ type: "subagent_item", parentToolCallId: "agent-1", item: step }),
    ).toMatchObject({
      type: "subagent_item",
      item: { id: "tool:bash-1" },
    });
    const summary = {
      type: "subagent_summary",
      parentToolCallId: "agent-1",
      subagent: { agentType: null, steps: 3, currentStep: "ls", report: null, inBackground: false },
    };
    expect(AgentChatEventSchema.parse(summary)).toEqual(summary);
    expect(
      AgentChatEventSchema.safeParse({
        type: "subagent_text_delta",
        parentToolCallId: "agent-1",
        itemId: "m",
        delta: "x",
      }).success,
    ).toBe(false);
  });

  it("caps the subagent page size", () => {
    expect(AgentChatSubagentQuerySchema.parse({ limit: "20" })).toEqual({ limit: 20 });
    expect(AgentChatSubagentQuerySchema.safeParse({ limit: "501" }).success).toBe(false);
  });
});
