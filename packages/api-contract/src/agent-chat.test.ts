import { expect, it } from "bun:test";
import { AgentChatSubagentQuerySchema } from "./agent-chat";

it("caps the subagent page size", () => {
  expect(AgentChatSubagentQuerySchema.parse({ limit: "20" })).toEqual({ limit: 20 });
  expect(AgentChatSubagentQuerySchema.safeParse({ limit: "501" }).success).toBe(false);
});
