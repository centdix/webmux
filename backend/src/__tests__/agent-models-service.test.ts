import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentModelsService } from "../services/agent-models-service";
import { FakeAcpAgent } from "./fake-acp-agent";

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "webmux-agent-models-"));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe("AgentModelsService", () => {
  it("lists an agent's models from one short-lived adapter, without the entry that means no choice", async () => {
    const agent = Object.assign(new FakeAcpAgent(), { models: ["default", "sonnet", "haiku"] });
    const service = new AgentModelsService({ launch: agent.launcher, cwd });

    const [first, second] = await Promise.all([service.list("claude"), service.list("claude")]);

    expect(first.ok && first.data.map((model) => model.value)).toEqual(["sonnet", "haiku"]);
    expect(second).toEqual(first);
    expect(agent.launches).toHaveLength(1);
    expect(agent.stops).toBe(1);
    expect(agent.prompts).toEqual([]);
  });

  it("reports a failure and asks again the next time", async () => {
    const agent = new FakeAcpAgent();
    agent.newSessionError = new Error("boom");
    const service = new AgentModelsService({ launch: agent.launcher, cwd });

    expect((await service.list("codex")).ok).toBe(false);
    agent.newSessionError = null;
    expect((await service.list("codex")).ok).toBe(true);
  });

  it("gives up on an adapter that does not answer", async () => {
    const agent = new FakeAcpAgent();
    agent.newSessionGate = new Promise(() => {});
    const service = new AgentModelsService({ launch: agent.launcher, cwd, timeoutMs: 20 });

    expect(await service.list("codex")).toEqual({ ok: false, error: "Codex did not answer in time" });
    expect(agent.stops).toBeGreaterThan(0);
  });
});
