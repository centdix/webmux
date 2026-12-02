import { describe, expect, it } from "bun:test";
import { AGENT_SETUP_PROMPT } from "@webmux/api-contract";
import { buildNoProjectsMessage } from "../services/no-projects-message";

describe("buildNoProjectsMessage", () => {
  it("points at the server's real URL and includes the agent prompt", () => {
    expect(buildNoProjectsMessage({ url: "http://localhost:6123", inUnconfiguredRepo: false })).toEqual([
      "No projects yet. Add one:",
      "  webmux project add /path/to/repo",
      "This writes a default .webmux.yaml (if missing) and starts serving it.",
      'Or click "Add project" at http://localhost:6123.',
      "",
      "Want your agent to set it up? Paste this:",
      `  ${AGENT_SETUP_PROMPT}`,
    ]);
  });

  it("suggests adding the current repo first when serve runs in a repo without config", () => {
    const lines = buildNoProjectsMessage({ url: "http://localhost:6123", inUnconfiguredRepo: true });
    expect(lines.slice(0, 3)).toEqual([
      "No projects yet. Add one:",
      "  webmux project add .",
      "  webmux project add /path/to/repo",
    ]);
  });
});
