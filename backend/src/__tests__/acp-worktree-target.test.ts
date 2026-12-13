import { describe, expect, it } from "bun:test";
import { resolveAcpChatAgent } from "../services/acp-worktree-target";
import { getAgentDefinition } from "../services/agent-registry";

describe("resolveAcpChatAgent", () => {
  const claude = getAgentDefinition({}, "claude");
  const codex = getAgentDefinition({}, "codex");
  const pi = getAgentDefinition({}, "pi");

  it("is the agent for a host claude or codex worktree when the flag is on", () => {
    expect(resolveAcpChatAgent({ enabled: true, agent: claude, runtime: "host" })).toBe("claude");
    expect(resolveAcpChatAgent({ enabled: true, agent: codex, runtime: "host" })).toBe("codex");
  });

  it("is null with the flag off, on docker, or for an agent without an ACP adapter", () => {
    expect(resolveAcpChatAgent({ enabled: false, agent: claude, runtime: "host" })).toBeNull();
    expect(resolveAcpChatAgent({ enabled: true, agent: claude, runtime: "docker" })).toBeNull();
    expect(resolveAcpChatAgent({ enabled: true, agent: pi, runtime: "host" })).toBeNull();
    expect(resolveAcpChatAgent({ enabled: true, agent: null, runtime: "host" })).toBeNull();
  });
});
