import { AGENT_ADAPTERS } from "../agents";
import type { AgentAcpSpec } from "../agents/types";
import type { AgentKind } from "../domain/config";

export const CLI_ACP_SPEC: AgentAcpSpec = {
  launch: { kind: "cli", args: ["acp"] },
  minCliVersion: null,
  yoloMode: null,
  env: {},
  systemPrompt: "launchEnv",
  launchEnv: async () => ({}),
};

/** Runs `run` with `kind`'s adapter given an ACP spec, as if the agent could chat. */
export async function withAcpSpec<T>(kind: AgentKind, run: () => Promise<T> | T): Promise<T> {
  const adapter = AGENT_ADAPTERS[kind];
  const saved = adapter.acp;
  adapter.acp = CLI_ACP_SPEC;
  try {
    return await run();
  } finally {
    adapter.acp = saved;
  }
}
