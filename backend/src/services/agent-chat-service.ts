import type { AgentDefinition } from "./agent-registry";

const CODEX_SUBMIT_DELAY_MS = 200;

export function resolveAgentTerminalSubmitDelayMs(input: {
  agentId: string | null;
  agent: AgentDefinition | null;
}): number {
  if (!input.agentId || !input.agent || input.agent.kind !== "builtin") return 0;
  return input.agent.implementation.agent === "codex" ? CODEX_SUBMIT_DELAY_MS : 0;
}
