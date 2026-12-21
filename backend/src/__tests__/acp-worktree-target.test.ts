import { afterAll, describe, expect, it } from "bun:test";
import type { AgentChatAgent } from "@webmux/api-contract";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeClaudeProjectDir } from "../agents/claude";
import { writeWorktreeMeta } from "../adapters/fs";
import { WORKTREE_META_SCHEMA_VERSION, type WorktreeMeta } from "../domain/model";
import {
  buildAgentConversationMeta,
  createAgentConfigChoices,
  fileConfigChoices,
  resolveAcpChatAgent,
  resolveAcpWorktreeTarget,
} from "../services/acp-worktree-target";
import { getAgentDefinition } from "../services/agent-registry";
import { withAcpSpec } from "./acp-spec-double";

describe("resolveAcpChatAgent", () => {
  const claude = getAgentDefinition({}, "claude");
  const codex = getAgentDefinition({}, "codex");
  const pi = getAgentDefinition({}, "pi");

  it("is the agent for a host claude, codex, opencode or pi worktree", () => {
    expect(resolveAcpChatAgent({ agent: claude, runtime: "host" })).toBe("claude");
    expect(resolveAcpChatAgent({ agent: codex, runtime: "host" })).toBe("codex");
    expect(resolveAcpChatAgent({ agent: getAgentDefinition({}, "opencode"), runtime: "host" })).toBe("opencode");
    expect(resolveAcpChatAgent({ agent: pi, runtime: "host" })).toBe("pi");
  });

  it("is null on docker, or for an agent without an ACP adapter", () => {
    expect(resolveAcpChatAgent({ agent: claude, runtime: "docker" })).toBeNull();
    const custom = getAgentDefinition({ mine: { label: "Mine", startCommand: "mine" } }, "mine");
    expect(resolveAcpChatAgent({ agent: custom, runtime: "host" })).toBeNull();
    expect(resolveAcpChatAgent({ agent: null, runtime: "host" })).toBeNull();
  });

  it("is any built-in agent whose adapter has an ACP spec", async () => {
    expect(await withAcpSpec("pi", () => resolveAcpChatAgent({ agent: pi, runtime: "host" }))).toBe("pi");
  });
});

describe("buildAgentConversationMeta", () => {
  it("saves each agent's session under its own provider", () => {
    const now = new Date("2026-12-01T00:00:00.000Z");
    const base = { conversationId: "s-1", cwd: "/wt", lastSeenAt: now.toISOString() };
    expect(buildAgentConversationMeta("claude", "s-1", "/wt", now)).toEqual({
      ...base,
      provider: "claudeCode",
      sessionId: "s-1",
    });
    expect(buildAgentConversationMeta("codex", "s-1", "/wt", now)).toEqual({
      ...base,
      provider: "codexAppServer",
      threadId: "s-1",
    });
    expect(buildAgentConversationMeta("opencode", "s-1", "/wt", now)).toEqual({
      ...base,
      provider: "opencode",
      sessionId: "s-1",
    });
    expect(buildAgentConversationMeta("pi", "s-1", "/wt", now)).toEqual({ ...base, provider: "pi", sessionId: "s-1" });
  });
});

describe("resolveAcpWorktreeTarget", () => {
  const dirs: string[] = [];

  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function resolveWithMeta(
    overrides: Partial<WorktreeMeta>,
    diskSessionIds: string[] = [],
    agent: AgentChatAgent = "claude",
  ) {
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
      agent,
      runtime: "host",
      startupEnvValues: {},
      ...overrides,
    });
    try {
      return await resolveAcpWorktreeTarget({
        worktreeId: "wt-1",
        agent,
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

  it("loads the session the chat saved for an agent that only chats over ACP", async () => {
    const conversation = { conversationId: "ses_1", cwd: "/wt", lastSeenAt: "x", sessionId: "ses_1" };
    const resolve = (provider: "opencode" | "claudeCode") =>
      withAcpSpec("opencode", () =>
        resolveWithMeta({ agentMode: "chat", conversation: { ...conversation, provider } }, [], "opencode"),
      );
    const resolved = await resolve("opencode");
    expect(resolved.ok && resolved.data).toMatchObject({
      agent: "opencode",
      agentBinary: "opencode",
      sessionId: "ses_1",
    });
    const other = await resolve("claudeCode");
    expect(other.ok && other.data.sessionId).toBeNull();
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

describe("createAgentConfigChoices", () => {
  it("keeps the last chat settings of each agent apart, in a directory it creates", async () => {
    const root = await mkdtemp(join(tmpdir(), "webmux-acp-agent-config-"));
    try {
      const store = createAgentConfigChoices(join(root, "acp"));
      expect(await store.read("codex")).toEqual([]);
      await store.write("codex", [{ configId: "model", value: "gpt-6.3-astra" }]);
      await store.write("claude", [{ configId: "model", value: "haiku" }]);
      expect(await store.read("codex")).toEqual([{ configId: "model", value: "gpt-6.3-astra" }]);
      expect(await store.read("claude")).toEqual([{ configId: "model", value: "haiku" }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
