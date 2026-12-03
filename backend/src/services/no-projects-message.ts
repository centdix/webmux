import { AGENT_SETUP_PROMPT } from "@webmux/api-contract";

export interface NoProjectsMessageInput {
  /** Dashboard URL of this server. */
  url: string;
  /** `serve` was launched inside a git repo that has no webmux config. */
  inUnconfiguredRepo: boolean;
}

/** Lines `serve` logs at startup when no project is loaded. */
export function buildNoProjectsMessage({ url, inUnconfiguredRepo }: NoProjectsMessageInput): string[] {
  return [
    "No projects yet. Add one:",
    ...(inUnconfiguredRepo ? ["  webmux project add ."] : []),
    "  webmux project add /path/to/repo",
    "This writes a default .webmux.yaml (if missing) and starts serving it.",
    `Or click "Add project" at ${url}.`,
    "",
    "Want your agent to set it up? Paste this:",
    `  ${AGENT_SETUP_PROMPT}`,
  ];
}
