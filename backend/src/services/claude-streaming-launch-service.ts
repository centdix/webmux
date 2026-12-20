import { buildRuntimeEnvMap, loadDotenvLocal } from "../adapters/fs";
import type { ProfileConfig } from "../domain/config";
import type { WorktreeMeta } from "../domain/model";
import { buildWebmuxCliSystemPrompt } from "./port-prompt";

/** What a server-owned agent process of a host worktree runs with: the worktree's env, the
 *  profile's yolo, and the system prompt (profile prompt + webmux CLI instructions). */
export interface HostAgentLaunchContext {
  env: Record<string, string>;
  yolo: boolean;
  systemPrompt: string;
}

export interface ClaudeStreamingLaunchContext {
  env: Record<string, string>;
  permissionMode: "bypassPermissions" | null;
  systemPrompt: string;
}

/** Null for a Docker worktree: the server cannot run its agent. */
export async function buildHostAgentLaunchContext(input: {
  meta: WorktreeMeta;
  profile: ProfileConfig;
  worktreePath: string;
}): Promise<HostAgentLaunchContext | null> {
  if (input.meta.runtime !== "host" || input.profile.runtime !== "host") {
    return null;
  }

  const dotenvValues = await loadDotenvLocal(input.worktreePath);
  return {
    env: buildRuntimeEnvMap(
      input.meta,
      {
        WEBMUX_WORKTREE_PATH: input.worktreePath,
      },
      dotenvValues,
    ),
    yolo: input.profile.yolo === true,
    systemPrompt: [input.profile.systemPrompt, buildWebmuxCliSystemPrompt()]
      .filter((part): part is string => part !== undefined && part.length > 0)
      .join("\n\n"),
  };
}

export async function buildClaudeStreamingLaunchContext(input: {
  meta: WorktreeMeta;
  profile: ProfileConfig;
  worktreePath: string;
}): Promise<ClaudeStreamingLaunchContext | null> {
  const context = await buildHostAgentLaunchContext(input);
  if (!context) return null;
  return {
    env: context.env,
    permissionMode: context.yolo ? "bypassPermissions" : null,
    systemPrompt: context.systemPrompt,
  };
}
