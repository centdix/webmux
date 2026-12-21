import { describe, expect, it } from "bun:test";
import { buildWebmuxCliSystemPrompt } from "../services/port-prompt";

describe("buildWebmuxCliSystemPrompt", () => {
  it("tells Claude to prefer webmux artifacts over claude.ai", () => {
    expect(buildWebmuxCliSystemPrompt("claude")).toContain("instead of publishing to claude.ai");
  });

  it("leaves the claude.ai guidance out for other agents", () => {
    const prompt = buildWebmuxCliSystemPrompt("codex");
    expect(prompt).toContain("webmux artifact add <path>");
    expect(prompt).not.toContain("claude.ai");
  });
});
