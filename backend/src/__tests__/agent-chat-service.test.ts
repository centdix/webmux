import { describe, expect, it } from "bun:test";
import { getAgentDefinition } from "../services/agent-registry";
import { resolveAgentTerminalSubmitDelayMs } from "../services/agent-chat-service";
import type { CustomAgents } from "../domain/config";

const CUSTOM_AGENTS: CustomAgents = {
  gemini: {
    label: "Gemini CLI",
    startCommand: 'gemini --prompt "${PROMPT}"',
  },
};

describe("resolveAgentTerminalSubmitDelayMs", () => {
  it("sends opencode terminal prompts without a submit delay", () => {
    expect(
      resolveAgentTerminalSubmitDelayMs({
        agentId: "opencode",
        agent: getAgentDefinition(CUSTOM_AGENTS, "opencode"),
      }),
    ).toBe(0);
  });

  it("uses the same terminal submit delay for built-in Codex prompts", () => {
    expect(
      resolveAgentTerminalSubmitDelayMs({
        agentId: "codex",
        agent: getAgentDefinition(CUSTOM_AGENTS, "codex"),
      }),
    ).toBe(200);

    expect(
      resolveAgentTerminalSubmitDelayMs({
        agentId: "claude",
        agent: getAgentDefinition(CUSTOM_AGENTS, "claude"),
      }),
    ).toBe(0);

    expect(
      resolveAgentTerminalSubmitDelayMs({
        agentId: "gemini",
        agent: getAgentDefinition(CUSTOM_AGENTS, "gemini"),
      }),
    ).toBe(0);
  });
});
