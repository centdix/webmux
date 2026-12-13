import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeWorktreeMeta } from "../adapters/fs";
import { WORKTREE_META_SCHEMA_VERSION, type WorktreeMeta } from "../domain/model";
import { resolveAcpChatAgent, resolveAcpWorktreeTarget } from "../services/acp-worktree-target";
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

describe("resolveAcpWorktreeTarget", () => {
  const dirs: string[] = [];

  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function resolveWithMeta(overrides: Partial<WorktreeMeta>) {
    const dir = await mkdtemp(join(tmpdir(), "webmux-acp-target-"));
    dirs.push(dir);
    const gitDir = join(dir, "git");
    await writeWorktreeMeta(gitDir, {
      schemaVersion: WORKTREE_META_SCHEMA_VERSION,
      worktreeId: "wt-1",
      branch: "feature",
      createdAt: "2026-12-01T00:00:00.000Z",
      profile: "default",
      agent: "claude",
      runtime: "host",
      startupEnvValues: {},
      ...overrides,
    });
    return await resolveAcpWorktreeTarget({
      worktreeId: "wt-1",
      agent: "claude",
      worktreePath: join(dir, "worktree"),
      gitDir,
      profiles: { default: { runtime: "host", envPassthrough: [], panes: [] } },
    });
  }

  it("refuses a worktree whose stored mode is not chat, which a switch to terminal writes first", async () => {
    expect(await resolveWithMeta({ agentMode: "terminal" })).toMatchObject({ ok: false, status: 409 });
    expect(await resolveWithMeta({})).toMatchObject({ ok: false, status: 409 });
    expect(await resolveWithMeta({ agentMode: "chat" })).toMatchObject({ ok: true });
  });
});
