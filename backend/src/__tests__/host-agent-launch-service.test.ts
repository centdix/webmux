import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProfileConfig } from "../domain/config";
import type { WorktreeMeta } from "../domain/model";
import { buildHostAgentLaunchContext } from "../services/host-agent-launch-service";
import { buildWebmuxCliSystemPrompt } from "../services/port-prompt";

const tempDirs: string[] = [];

function makeMeta(overrides: Partial<WorktreeMeta> = {}): WorktreeMeta {
  return {
    schemaVersion: 1,
    worktreeId: "wt_claude",
    branch: "feature/claude-stream",
    createdAt: "2026-05-28T10:00:00.000Z",
    profile: "default",
    agent: "claude",
    runtime: "host",
    startupEnvValues: {
      STARTUP_TOKEN: "startup-token",
    },
    ...overrides,
  };
}

function makeProfile(overrides: Partial<ProfileConfig> = {}): ProfileConfig {
  return {
    runtime: "host",
    envPassthrough: [],
    panes: [],
    ...overrides,
  };
}

describe("buildHostAgentLaunchContext", () => {
  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("matches the managed terminal runtime env for host agents", async () => {
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-claude-stream-"));
    tempDirs.push(worktreePath);
    await Bun.write(join(worktreePath, ".env.local"), "DOTENV_ONLY=local-value\n");

    const context = await buildHostAgentLaunchContext({
      agentId: "claude",
      meta: makeMeta(),
      profile: makeProfile({
        yolo: true,
        systemPrompt: "Ship carefully",
      }),
      worktreePath,
    });

    expect(context).toEqual({
      env: {
        DOTENV_ONLY: "local-value",
        STARTUP_TOKEN: "startup-token",
        WEBMUX_WORKTREE_PATH: worktreePath,
        WEBMUX_WORKTREE_ID: "wt_claude",
        WEBMUX_BRANCH: "feature/claude-stream",
        WEBMUX_PROFILE: "default",
        WEBMUX_AGENT: "claude",
        WEBMUX_RUNTIME: "host",
      },
      yolo: true,
      systemPrompt: `Ship carefully\n\n${buildWebmuxCliSystemPrompt("claude")}`,
    });
  });

  it("gives the agent the webmux port instructions without a profile prompt", async () => {
    const worktreePath = await mkdtemp(join(tmpdir(), "webmux-claude-stream-"));
    tempDirs.push(worktreePath);

    const context = await buildHostAgentLaunchContext({
      agentId: "claude",
      meta: makeMeta(),
      profile: makeProfile(),
      worktreePath,
    });

    expect(context?.systemPrompt).toBe(buildWebmuxCliSystemPrompt("claude"));
  });

  it("does not build a launch context for non-host runtimes", async () => {
    const context = await buildHostAgentLaunchContext({
      agentId: "claude",
      meta: makeMeta({ runtime: "docker" }),
      profile: makeProfile({ runtime: "docker", image: "node:22" }),
      worktreePath: "/repo/__worktrees/feature/claude-stream",
    });

    expect(context).toBeNull();
  });
});
