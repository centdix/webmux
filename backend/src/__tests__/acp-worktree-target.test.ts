import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeClaudeProjectDir } from "../adapters/claude-cli";
import { writeWorktreeMeta } from "../adapters/fs";
import { WORKTREE_META_SCHEMA_VERSION, type WorktreeMeta } from "../domain/model";
import { fileConfigChoices, resolveAcpChatAgent, resolveAcpWorktreeTarget } from "../services/acp-worktree-target";
import { getAgentDefinition } from "../services/agent-registry";

describe("resolveAcpChatAgent", () => {
  const claude = getAgentDefinition({}, "claude");
  const codex = getAgentDefinition({}, "codex");
  const pi = getAgentDefinition({}, "pi");

  it("is the agent for a host claude or codex worktree", () => {
    expect(resolveAcpChatAgent({ agent: claude, runtime: "host" })).toBe("claude");
    expect(resolveAcpChatAgent({ agent: codex, runtime: "host" })).toBe("codex");
  });

  it("is null on docker, or for an agent without an ACP adapter", () => {
    expect(resolveAcpChatAgent({ agent: claude, runtime: "docker" })).toBeNull();
    expect(resolveAcpChatAgent({ agent: pi, runtime: "host" })).toBeNull();
    expect(resolveAcpChatAgent({ agent: getAgentDefinition({}, "opencode"), runtime: "host" })).toBeNull();
    const custom = getAgentDefinition({ mine: { label: "Mine", startCommand: "mine" } }, "mine");
    expect(resolveAcpChatAgent({ agent: custom, runtime: "host" })).toBeNull();
    expect(resolveAcpChatAgent({ agent: null, runtime: "host" })).toBeNull();
  });
});

describe("resolveAcpWorktreeTarget", () => {
  const dirs: string[] = [];

  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function resolveWithMeta(overrides: Partial<WorktreeMeta>, diskSessionIds: string[] = []) {
    const dir = await mkdtemp(join(tmpdir(), "webmux-acp-target-"));
    dirs.push(dir);
    const home = Bun.env.HOME;
    Bun.env.HOME = join(dir, "home");
    const sessionsDir = join(dir, "home", ".claude", "projects", encodeClaudeProjectDir(join(dir, "worktree")));
    await mkdir(sessionsDir, { recursive: true });
    for (const sessionId of diskSessionIds) await Bun.write(join(sessionsDir, `${sessionId}.jsonl`), "{}\n");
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
    try {
      return await resolveAcpWorktreeTarget({
        worktreeId: "wt-1",
        agent: "claude",
        worktreePath: join(dir, "worktree"),
        gitDir,
        profiles: { default: { runtime: "host", envPassthrough: [], panes: [] } },
      });
    } finally {
      Bun.env.HOME = home;
    }
  }

  it("refuses a worktree whose stored mode is not chat, which a switch to terminal writes first", async () => {
    expect(await resolveWithMeta({ agentMode: "terminal" })).toMatchObject({ ok: false, status: 409 });
    expect(await resolveWithMeta({})).toMatchObject({ ok: false, status: 409 });
    expect(await resolveWithMeta({ agentMode: "chat" })).toMatchObject({ ok: true });
  });

  it("starts a new session for a chat that never had one, not one an earlier worktree at its path left", async () => {
    const resolved = await resolveWithMeta({ agentMode: "chat" }, ["earlier-worktree-session"]);
    expect(resolved.ok && resolved.data.sessionId).toBeNull();
  });
});

describe("fileConfigChoices", () => {
  it("keeps the chat settings in the worktree's webmux storage, in order, and reads nothing it cannot use", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "webmux-acp-config-"));
    try {
      expect(await fileConfigChoices.read(gitDir)).toEqual([]);
      const choices = [
        { configId: "model", value: "haiku" },
        { configId: "fast", value: true },
      ];
      await fileConfigChoices.write(gitDir, choices);
      expect(await fileConfigChoices.read(gitDir)).toEqual(choices);
      await Bun.write(join(gitDir, "webmux", "acp-config.json"), JSON.stringify([{ configId: "mode" }, ...choices]));
      expect(await fileConfigChoices.read(gitDir)).toEqual(choices);
    } finally {
      await rm(gitDir, { recursive: true, force: true });
    }
  });
});
