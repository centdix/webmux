import { describe, expect, it } from "bun:test";
import { RequestError, type SessionUpdate, type StateUpdate } from "@agentclientprotocol/sdk";
import type { AgentChatEvent, AgentChatItem } from "@webmux/api-contract";
import type { RuntimeEvent } from "../domain/events";
import type { AcpConfigChoice } from "../domain/model";
import {
  type AcpConfigChoiceStore,
  type AcpTurnMarker,
  type AcpTurnMarkerStore,
  type AcpWorktreeTarget,
  AcpSessionService,
  SUBAGENT_TEXT_THROTTLE_MS,
} from "../services/acp-session-service";
import { MAX_QUEUED_MESSAGES } from "../services/acp-message-queue";
import { FakeAcpAgent, type FakePromptContext } from "./fake-acp-agent";

const WORKTREE = "wt-1";
const SUBAGENT = "sub-1";

/** What announces a subagent, then says how it goes. */
function subagentUpdate(state: StateUpdate, title?: string): SessionUpdate {
  return { sessionUpdate: "subagent_update", sessionId: SUBAGENT, title, state };
}

function makeTarget(overrides: Partial<AcpWorktreeTarget> = {}): AcpWorktreeTarget {
  return {
    worktreeId: WORKTREE,
    agent: "claude",
    agentBinary: "claude",
    spec: {
      launch: { kind: "package", adapterPackage: "fake", adapterEntry: "index.js", cliPathEnv: "FAKE_CLI" },
      minCliVersion: null,
      yoloMode: "bypassPermissions",
      systemPrompt: "session",
      env: {},
    },
    cwd: "/repo/wt-1",
    gitDir: "/repo/.git/worktrees/wt-1",
    env: { WEBMUX_WORKTREE_ID: WORKTREE },
    systemPrompt: "webmux rules",
    yolo: false,
    sessionId: null,
    ...overrides,
  };
}

class MemoryTurnMarkers implements AcpTurnMarkerStore {
  readonly markers = new Map<string, AcpTurnMarker>();
  async read(gitDir: string): Promise<AcpTurnMarker | null> {
    return this.markers.get(gitDir) ?? null;
  }
  async write(gitDir: string, marker: AcpTurnMarker): Promise<void> {
    this.markers.set(gitDir, marker);
  }
  async clear(gitDir: string): Promise<void> {
    this.markers.delete(gitDir);
  }
}

class MemoryConfigChoices implements AcpConfigChoiceStore {
  readonly choices = new Map<string, AcpConfigChoice[]>();
  async read(key: string): Promise<AcpConfigChoice[]> {
    return this.choices.get(key) ?? [];
  }
  async write(key: string, choices: AcpConfigChoice[]): Promise<void> {
    this.choices.set(key, choices);
  }
}

function setup(
  options: {
    target?: Partial<AcpWorktreeTarget>;
    idleTimeoutMs?: number;
    agent?: FakeAcpAgent;
    markers?: MemoryTurnMarkers;
    choices?: MemoryConfigChoices;
    agentChoices?: MemoryConfigChoices;
  } = {},
): {
  service: AcpSessionService;
  agent: FakeAcpAgent;
  markers: MemoryTurnMarkers;
  choices: MemoryConfigChoices;
  runtimeEvents: RuntimeEvent[];
  savedSessionIds: string[];
  events: AgentChatEvent[];
} {
  const agent = options.agent ?? new FakeAcpAgent();
  const markers = options.markers ?? new MemoryTurnMarkers();
  const choices = options.choices ?? new MemoryConfigChoices();
  const agentChoices = options.agentChoices ?? new MemoryConfigChoices();
  const runtimeEvents: RuntimeEvent[] = [];
  const savedSessionIds: string[] = [];
  const events: AgentChatEvent[] = [];
  const service = new AcpSessionService({
    launch: agent.launcher,
    resolveTarget: async () => ({ ok: true, data: makeTarget(options.target) }),
    saveSessionId: async (_target, sessionId) => {
      savedSessionIds.push(sessionId);
    },
    turnMarkers: markers,
    configChoices: choices,
    agentConfigChoices: agentChoices,
    emitRuntimeEvent: (event) => runtimeEvents.push(event),
    ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
  });
  service.subscribe(WORKTREE, (event) => events.push(event));
  return { service, agent, markers, choices, runtimeEvents, savedSessionIds, events };
}

async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(2);
  }
}

function lastItem(events: AgentChatEvent[], type: AgentChatItem["type"]): AgentChatItem | null {
  for (const event of [...events].reverse()) {
    if (event.type === "item" && event.item.type === type) return event.item;
  }
  return null;
}

function turnIdOf(sent: Awaited<ReturnType<AcpSessionService["send"]>>): string {
  return sent.ok && sent.data.delivery !== "queued" ? sent.data.turnId : "";
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("AcpSessionService", () => {
  it("creates a session with the webmux system prompt on first attach and saves its id", async () => {
    const { service, agent, savedSessionIds } = setup();
    const attached = await service.attach(WORKTREE);
    expect(attached.ok && attached.data.session).toMatchObject({
      adapter: "ready",
      sessionId: "session-1",
      running: false,
    });
    expect(attached.ok && attached.data.session.configOptions[0]).toMatchObject({
      id: "mode",
      currentValue: "default",
    });
    expect(agent.newSessions).toEqual([{ cwd: "/repo/wt-1", systemPrompt: "webmux rules" }]);
    expect(savedSessionIds).toEqual(["session-1"]);
  });

  it("runs a turn: streams items, reports status from the stream, and clears the turn marker", async () => {
    const { service, agent, markers, runtimeEvents, events } = setup();
    const gate = deferred();
    agent.onPrompt = async (context) => {
      await context.update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "po" },
        messageId: "m",
      });
      await gate.promise;
      await context.update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ng" },
        messageId: "m",
      });
      return "end_turn";
    };
    const sent = await service.send(WORKTREE, "ping");
    expect(sent.ok).toBe(true);
    expect(sent.ok && sent.data.delivery).toBe("started");
    const turnId = turnIdOf(sent);
    await until(() => lastItem(events, "agent_message") !== null);
    const marker = markers.markers.get("/repo/.git/worktrees/wt-1");
    expect(marker).toMatchObject({ sessionId: "session-1", turnId });
    expect(service.snapshot(WORKTREE)?.session).toMatchObject({
      running: true,
      activeTurnId: turnId,
      activeTurnStartedAt: marker?.startedAt,
    });

    gate.resolve();
    await until(() => service.snapshot(WORKTREE)?.session.running === false);
    expect(events.filter((event) => event.type === "text_delta")).toEqual([
      { type: "text_delta", itemId: "agent_message:m", delta: "ng" },
    ]);
    const items = service.snapshot(WORKTREE)?.items ?? [];
    expect(items.map((item) => [item.type, item.turnId])).toEqual([
      ["user_message", turnId],
      ["agent_message", turnId],
    ]);
    expect(items[1]).toMatchObject({ text: "pong" });
    expect(service.snapshot(WORKTREE)?.session.lastStopReason).toBe("end_turn");
    expect(runtimeEvents.map((event) => event.type)).toEqual(["agent_status_changed", "agent_stopped"]);
    expect(markers.markers.size).toBe(0);
  });

  it("holds a permission server-side until it is answered, and reports the wait", async () => {
    const { service, agent, runtimeEvents, events } = setup();
    let outcome: unknown = null;
    agent.onPrompt = async (context) => {
      const response = await context.client.request("session/request_permission", {
        sessionId: context.sessionId,
        toolCall: { toolCallId: "call-1", title: "touch a.txt", kind: "execute", rawInput: { command: "touch a.txt" } },
        options: [
          { optionId: "allow", name: "Yes", kind: "allow_once" },
          { optionId: "deny", name: "No", kind: "reject_once" },
        ],
      });
      outcome = response.outcome;
      return "end_turn";
    };
    await service.send(WORKTREE, "touch it");
    await until(() => service.snapshot(WORKTREE)?.session.waiting === true);

    // Survives a page reload: a fresh snapshot still lists it.
    const pending = service.snapshot(WORKTREE)?.pending ?? [];
    expect(pending).toHaveLength(1);
    const request = pending[0];
    expect(request).toMatchObject({ type: "permission_request", status: "pending", title: "touch a.txt" });
    expect(runtimeEvents.at(-1)).toMatchObject({ type: "agent_status_changed", lifecycle: "idle" });

    const requestId = request?.id ?? "";
    expect(service.answerPermission(WORKTREE, requestId, "nope")).toMatchObject({ ok: false, status: 400 });
    expect(service.answerPermission(WORKTREE, "other", "allow")).toMatchObject({ ok: false, status: 404 });
    expect(service.answerPermission(WORKTREE, requestId, "allow")).toEqual({ ok: true, data: null });
    await until(() => service.snapshot(WORKTREE)?.session.running === false);
    expect(outcome).toEqual({ outcome: "selected", optionId: "allow" });
    expect(lastItem(events, "permission_request")).toMatchObject({ status: "selected", selectedOptionId: "allow" });
    expect(
      runtimeEvents.map((event) => (event.type === "agent_status_changed" ? event.lifecycle : event.type)),
    ).toEqual(["running", "idle", "running", "agent_stopped"]);
  });

  it("reports one wait for permissions asked in parallel, and resumes once all are answered", async () => {
    const { service, agent, runtimeEvents } = setup();
    agent.onPrompt = async (context) => {
      const ask = (toolCallId: string): Promise<unknown> =>
        context.client.request("session/request_permission", {
          sessionId: context.sessionId,
          toolCall: { toolCallId, title: toolCallId, kind: "execute", rawInput: {} },
          options: [{ optionId: "allow", name: "Yes", kind: "allow_once" }],
        });
      await Promise.all([ask("call-1"), ask("call-2")]);
      return "end_turn";
    };
    await service.send(WORKTREE, "touch both");
    await until(() => service.snapshot(WORKTREE)?.pending.length === 2);

    for (const request of service.snapshot(WORKTREE)?.pending ?? []) {
      service.answerPermission(WORKTREE, request.id, "allow");
    }
    await until(() => service.snapshot(WORKTREE)?.session.running === false);

    expect(
      runtimeEvents.map((event) => (event.type === "agent_status_changed" ? event.lifecycle : event.type)),
    ).toEqual(["running", "idle", "running", "agent_stopped"]);
  });

  it("cancels a turn with a pending permission: session/cancel, then the request answers cancelled", async () => {
    const { service, agent } = setup();
    let outcome: unknown = null;
    agent.onPrompt = async (context) => {
      const response = await context.client.request("session/request_permission", {
        sessionId: context.sessionId,
        toolCall: { toolCallId: "call-1", title: "rm -rf build", kind: "execute" },
        options: [{ optionId: "allow", name: "Yes", kind: "allow_once" }],
      });
      outcome = response.outcome;
      await context.cancelled;
      return "cancelled";
    };
    await service.send(WORKTREE, "clean");
    await until(() => service.snapshot(WORKTREE)?.session.waiting === true);
    expect(await service.cancel(WORKTREE)).toEqual({ ok: true, data: { cancelled: true } });
    await until(() => service.snapshot(WORKTREE)?.session.running === false);
    expect(outcome).toEqual({ outcome: "cancelled" });
    expect(service.snapshot(WORKTREE)?.session).toMatchObject({ waiting: false, lastStopReason: "cancelled" });
    expect(await service.cancel(WORKTREE)).toEqual({ ok: true, data: { cancelled: false } });
  });

  it("answers a question (elicitation) with the user's form content", async () => {
    const { service, agent } = setup();
    let answer: unknown = null;
    agent.onPrompt = async (context) => {
      answer = await context.client.request("elicitation/create", {
        mode: "form",
        sessionId: context.sessionId,
        message: "Colour?",
        requestedSchema: {
          type: "object",
          properties: { colour: { type: "string", oneOf: [{ const: "Red", title: "Red" }] } },
          required: ["colour"],
        },
      });
      return "end_turn";
    };
    await service.send(WORKTREE, "ask me");
    await until(() => service.snapshot(WORKTREE)?.session.waiting === true);
    const question = service.snapshot(WORKTREE)?.pending[0];
    expect(question).toMatchObject({
      type: "elicitation",
      message: "Colour?",
      fields: [{ key: "colour", required: true }],
    });
    expect(
      service.answerElicitation(WORKTREE, question?.id ?? "", { action: "accept", content: { colour: "Red" } }),
    ).toEqual({ ok: true, data: null });
    await until(() => service.snapshot(WORKTREE)?.session.running === false);
    expect(answer).toEqual({ action: "accept", content: { colour: "Red" } });
  });

  it("refuses an answer that does not fit the question's form", async () => {
    const { service, agent } = setup();
    let answer: unknown = null;
    agent.onPrompt = async (context) => {
      answer = await context.client.request("elicitation/create", {
        mode: "form",
        sessionId: context.sessionId,
        message: "Pick",
        requestedSchema: {
          type: "object",
          properties: {
            colour: { type: "string", oneOf: [{ const: "Red", title: "Red" }] },
            count: { type: "integer" },
            tags: { type: "array", items: { anyOf: [{ const: "a", title: "A" }] } },
            note: { type: "string" },
          },
          required: ["colour"],
        },
      });
      return "end_turn";
    };
    await service.send(WORKTREE, "ask me");
    await until(() => service.snapshot(WORKTREE)?.session.waiting === true);
    const id = service.snapshot(WORKTREE)?.pending[0]?.id ?? "";
    const accept = (content: Record<string, string | number | boolean | string[]>): unknown =>
      service.answerElicitation(WORKTREE, id, { action: "accept", content });

    expect(accept({ colour: "Green" })).toMatchObject({ ok: false, status: 400 });
    expect(accept({ note: "x" })).toMatchObject({ ok: false, status: 400 });
    expect(accept({ colour: "Red", extra: "x" })).toMatchObject({ ok: false, status: 400 });
    expect(accept({ colour: "Red", count: 1.5 })).toMatchObject({ ok: false, status: 400 });
    expect(accept({ colour: "Red", tags: ["b"] })).toMatchObject({ ok: false, status: 400 });
    expect(accept({ colour: true })).toMatchObject({ ok: false, status: 400 });
    expect(service.snapshot(WORKTREE)?.session.waiting).toBe(true);

    const content = { colour: "Red", count: 2, tags: ["a"], note: "free text" };
    expect(accept(content)).toEqual({ ok: true, data: null });
    await until(() => service.snapshot(WORKTREE)?.session.running === false);
    expect(answer).toEqual({ action: "accept", content });
  });

  it("reports the PR urls a shell command printed, once", async () => {
    const { service, agent, runtimeEvents } = setup();
    agent.onPrompt = async (context) => {
      await context.update({
        sessionUpdate: "tool_call",
        toolCallId: "c1",
        title: "gh pr create --fill",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "gh pr create --fill" },
      });
      await context.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "c1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "https://github.com/o/r/pull/7" } }],
      });
      await context.update({ sessionUpdate: "tool_call_update", toolCallId: "c1", title: "gh pr create --fill" });
      return "end_turn";
    };
    await service.send(WORKTREE, "open a PR");
    await until(() => service.snapshot(WORKTREE)?.session.running === false);
    expect(runtimeEvents.filter((event) => event.type === "pr_urls_printed")).toEqual([
      {
        type: "pr_urls_printed",
        worktreeId: WORKTREE,
        urls: ["https://github.com/o/r/pull/7"],
        startedAt: expect.any(Number),
      },
    ]);
  });

  it("streams a subagent's steps apart from the transcript, keeps its permission pending in view, and reports its PR", async () => {
    const { service, agent, runtimeEvents, events } = setup();
    agent.onPrompt = async (context) => {
      await context.update(subagentUpdate({ state: "running" }, "Open the PR"));
      await context.update(
        {
          sessionUpdate: "tool_call",
          toolCallId: "c1",
          title: "gh pr create --fill",
          kind: "execute",
          status: "pending",
          rawInput: { command: "gh pr create --fill" },
        },
        SUBAGENT,
      );
      await context.client.request("session/request_permission", {
        sessionId: SUBAGENT,
        toolCall: { toolCallId: "c1", title: "gh pr create --fill", kind: "execute" },
        options: [{ optionId: "allow", name: "Yes", kind: "allow_once" }],
      });
      await context.update(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "c1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "https://github.com/o/r/pull/8" } }],
        },
        SUBAGENT,
      );
      await context.update(subagentUpdate({ state: "idle", stopReason: "end_turn" }));
      return "end_turn";
    };
    await service.send(WORKTREE, "open a PR with a subagent");
    await until(() => service.snapshot(WORKTREE)?.session.waiting === true);
    const waiting = service.snapshot(WORKTREE);
    expect(waiting?.items.map((item) => item.id)).toEqual([
      expect.stringMatching(/^user:/),
      `subagent:${SUBAGENT}`,
      expect.any(String),
    ]);
    expect(waiting?.pending).toMatchObject([{ type: "permission_request", toolCallId: "c1", status: "pending" }]);
    expect(waiting?.items[1]).toMatchObject({ steps: 1, currentStep: "gh pr create --fill" });

    const requestId = waiting?.pending[0]?.id ?? "";
    expect(service.answerPermission(WORKTREE, requestId, "allow").ok).toBe(true);
    await until(() => service.snapshot(WORKTREE)?.session.running === false);

    expect(events.some((event) => event.type === "item" && event.item.id === "tool:c1")).toBe(false);
    expect(events.filter((event) => event.type === "subagent_item").at(-1)).toMatchObject({
      subagentId: SUBAGENT,
      item: { id: "tool:c1", status: "completed" },
    });
    expect(service.subagent(WORKTREE, SUBAGENT)).toMatchObject({
      ok: true,
      data: { epoch: expect.any(String), items: [{ id: "tool:c1" }], hasMore: false },
    });
    expect(service.subagent(WORKTREE, "unknown")).toMatchObject({ ok: true, data: { items: [], hasMore: false } });
    expect(runtimeEvents.filter((event) => event.type === "pr_urls_printed")).toEqual([
      {
        type: "pr_urls_printed",
        worktreeId: WORKTREE,
        urls: ["https://github.com/o/r/pull/8"],
        startedAt: expect.any(Number),
      },
    ]);
  });

  it("sends a subagent's text whole and coalesced, before its next step and at the turn's end", async () => {
    const { service, agent, events } = setup();
    agent.onPrompt = async (context) => {
      const say = (text: string): Promise<void> =>
        context.update(
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId: "m1" },
          SUBAGENT,
        );
      await context.update(subagentUpdate({ state: "running" }, "Look"));
      await say("a");
      await say("b");
      await say("c");
      await context.update(
        { sessionUpdate: "tool_call", toolCallId: "c1", title: "ls", kind: "execute", status: "in_progress" },
        SUBAGENT,
      );
      await say("d");
      await say("e");
      return "end_turn";
    };
    await service.send(WORKTREE, "go");
    await until(() => service.snapshot(WORKTREE)?.session.running === false);
    const subagentEvents = events.flatMap((event) =>
      event.type === "subagent_item"
        ? [event.item.type === "agent_message" ? `text:${event.item.text}` : event.item.id]
        : [],
    );
    expect(subagentEvents).toEqual(["text:abc", "tool:c1", "text:abcde"]);
  });

  it("flushes a subagent's held text after the throttle window", async () => {
    const { service, agent, events } = setup();
    let release: () => void = () => {};
    agent.onPrompt = async (context) => {
      await context.update(subagentUpdate({ state: "running" }, "Look"));
      await context.update(
        { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
        SUBAGENT,
      );
      await new Promise<void>((resolve) => (release = resolve));
      return "end_turn";
    };
    await service.send(WORKTREE, "go");
    await until(() => events.some((event) => event.type === "subagent_item"), SUBAGENT_TEXT_THROTTLE_MS * 8);
    expect(events.find((event) => event.type === "subagent_item")).toMatchObject({
      item: { type: "thought", text: "thinking" },
    });
    release();
    await until(() => service.snapshot(WORKTREE)?.session.running === false);
  });

  it("starts a yolo profile's session in the adapter's bypass mode", async () => {
    const { service, agent } = setup({ target: { yolo: true } });
    const attached = await service.attach(WORKTREE);
    expect(agent.configCalls).toEqual([{ configId: "mode", value: "bypassPermissions" }]);
    expect(attached.ok && attached.data.session.configOptions[0]?.currentValue).toBe("bypassPermissions");
  });

  it("leaves the system prompt off session/new for an agent that takes it at launch", async () => {
    const { service, agent } = setup({
      target: { spec: { ...makeTarget().spec, systemPrompt: "launchEnv", launchEnv: async () => ({}) } },
    });
    await service.attach(WORKTREE);
    expect(agent.newSessions).toEqual([{ cwd: "/repo/wt-1", systemPrompt: null }]);
  });

  it("leaves the system prompt off session/load for an agent that takes it at launch", async () => {
    const agent = new FakeAcpAgent();
    agent.history.set("session-9", []);
    const spec = { ...makeTarget().spec, systemPrompt: "launchEnv" as const, launchEnv: async () => ({}) };
    const { service } = setup({ agent, target: { sessionId: "session-9", spec } });
    await service.attach(WORKTREE);
    expect(agent.loads).toEqual(["session-9"]);
    expect(agent.loadSystemPrompts).toEqual([null]);
  });

  it("fails a start the agent refuses for want of a login, saying where to log in, and retries on the next attach", async () => {
    const agent = new FakeAcpAgent();
    agent.newSessionError = RequestError.authRequired({}, "Configure an API key or log in with an OAuth provider.");
    const { service } = setup({ agent });
    const failed = await service.attach(WORKTREE);
    expect(failed.ok && failed.data.session).toMatchObject({
      adapter: "failed",
      error:
        "Authentication required: Configure an API key or log in with an OAuth provider. Log in by running `claude` in a terminal, then reopen the chat.",
    });

    agent.newSessionError = null;
    const retried = await service.attach(WORKTREE);
    expect(retried.ok && retried.data.session).toMatchObject({ adapter: "ready", error: null });
  });

  it("sets no mode for a yolo profile when the agent advertises no bypass mode", async () => {
    const { service, agent } = setup({ target: { yolo: true, spec: { ...makeTarget().spec, yoloMode: null } } });
    await service.attach(WORKTREE);
    expect(agent.configCalls).toEqual([]);
  });

  it("sets only advertised config options, with a valid value", async () => {
    const { service, agent } = setup();
    expect(await service.setConfigOption(WORKTREE, "effort", "x")).toMatchObject({ ok: false, status: 404 });
    expect(await service.setConfigOption(WORKTREE, "mode", "nope")).toMatchObject({ ok: false, status: 400 });
    const set = await service.setConfigOption(WORKTREE, "mode", "plan");
    expect(set.ok && set.data.configOptions[0]?.currentValue).toBe("plan");
    expect(agent.configCalls).toEqual([{ configId: "mode", value: "plan" }]);
  });

  it("keeps the user's config choices across an idle stop and re-applies them before the next prompt", async () => {
    const { service, agent, choices } = setup({ idleTimeoutMs: 30 });
    await service.attach(WORKTREE);
    await service.setConfigOption(WORKTREE, "model", "haiku");
    await service.setConfigOption(WORKTREE, "mode", "plan");
    await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");

    agent.history.set("session-1", []);
    expect((await service.send(WORKTREE, "after reload")).ok).toBe(true);
    await until(() => service.snapshot(WORKTREE)?.session.running === false);
    expect(agent.loads).toEqual(["session-1"]);
    expect(agent.prompts.at(-1)).toMatchObject({ text: "after reload", model: "haiku", mode: "plan" });
    const options = service.snapshot(WORKTREE)?.session.configOptions ?? [];
    expect(options.map((option) => [option.id, option.currentValue])).toEqual([
      ["mode", "plan"],
      ["model", "haiku"],
    ]);
    expect(choices.choices.get(makeTarget().gitDir)).toEqual([
      { configId: "model", value: "haiku" },
      { configId: "mode", value: "plan" },
    ]);
  });

  it("keeps the user's config choices across a server restart and a chat -> terminal -> chat round trip", async () => {
    const agent = new FakeAcpAgent();
    agent.history.set("session-1", []);
    const choices = new MemoryConfigChoices();
    const first = setup({ agent, choices });
    await first.service.attach(WORKTREE);
    await first.service.setConfigOption(WORKTREE, "model", "haiku");
    await first.service.shutdown();

    const restarted = setup({ agent, choices, target: { sessionId: "session-1" } });
    const attached = await restarted.service.attach(WORKTREE);
    expect(attached.ok && attached.data.session.configOptions.find((option) => option.id === "model")).toMatchObject({
      currentValue: "haiku",
    });

    await restarted.service.stop(WORKTREE);
    const back = await restarted.service.attach(WORKTREE);
    expect(back.ok && back.data.session.configOptions.find((option) => option.id === "model")).toMatchObject({
      currentValue: "haiku",
    });
    expect(agent.loads).toEqual(["session-1", "session-1"]);
  });

  it("puts the user's mode choice before the profile's yolo mode, and keeps yolo when nothing was chosen", async () => {
    const choices = new MemoryConfigChoices();
    await choices.write(makeTarget().gitDir, [{ configId: "mode", value: "plan" }]);
    const { service, agent } = setup({ choices, target: { yolo: true } });
    const attached = await service.attach(WORKTREE);
    expect(attached.ok && attached.data.session.configOptions[0]?.currentValue).toBe("plan");
    expect(agent.configCalls).toEqual([{ configId: "mode", value: "plan" }]);

    await choices.write(makeTarget().gitDir, [{ configId: "model", value: "haiku" }]);
    const { service: yolo } = setup({ choices, target: { yolo: true } });
    const yoloAttached = await yolo.attach(WORKTREE);
    expect(yoloAttached.ok && yoloAttached.data.session.configOptions.map((option) => option.currentValue)).toEqual([
      "bypassPermissions",
      "haiku",
    ]);
  });

  it("skips a choice the adapter no longer offers, says so, and forgets it", async () => {
    const choices = new MemoryConfigChoices();
    await choices.write(makeTarget().gitDir, [
      { configId: "model", value: "opus-retired" },
      { configId: "effort", value: "max" },
      { configId: "mode", value: "plan" },
    ]);
    const { service, agent } = setup({ choices });
    const attached = await service.attach(WORKTREE);
    expect(attached.ok && attached.data.session.adapter).toBe("ready");
    expect(attached.ok && attached.data.session.configOptions.map((option) => option.currentValue)).toEqual([
      "plan",
      "sonnet",
    ]);
    expect(agent.configCalls).toEqual([{ configId: "mode", value: "plan" }]);
    const notice = attached.ok ? attached.data.items.find((item) => item.type === "notice") : undefined;
    expect(notice).toMatchObject({ severity: "warning" });
    expect(notice?.type === "notice" && notice.text).toContain("opus-retired");
    expect(choices.choices.get(makeTarget().gitDir)).toEqual([{ configId: "mode", value: "plan" }]);
  });

  it("launches the adapter with the user's choices when it loads a session, not when it creates one", async () => {
    const { service, agent } = setup({ idleTimeoutMs: 30 });
    await service.attach(WORKTREE);
    await service.setConfigOption(WORKTREE, "model", "haiku");
    await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");
    agent.history.set("session-1", []);
    await service.attach(WORKTREE);
    await service.newSession(WORKTREE);
    expect(agent.launchChoices).toEqual([[], [{ configId: "model", value: "haiku" }], []]);
  });

  it("starts a new worktree on the model and effort last chosen for its agent, not on the mode", async () => {
    const agentWithEfforts = (): FakeAcpAgent => Object.assign(new FakeAcpAgent(), { efforts: ["low", "high"] });
    const agentChoices = new MemoryConfigChoices();
    const { service: first } = setup({
      agent: agentWithEfforts(),
      agentChoices,
      target: { gitDir: "/repo/.git/worktrees/first" },
    });
    await first.attach(WORKTREE);
    await first.setConfigOption(WORKTREE, "mode", "bypassPermissions");
    expect(agentChoices.choices.size).toBe(0);
    await first.setConfigOption(WORKTREE, "effort", "high");
    await first.setConfigOption(WORKTREE, "model", "haiku");

    const { service: second, choices } = setup({ agent: agentWithEfforts(), agentChoices });
    const attached = await second.attach(WORKTREE);
    expect(
      attached.ok && attached.data.session.configOptions.map((option) => [option.id, option.currentValue]),
    ).toEqual([
      ["mode", "default"],
      ["model", "haiku"],
      ["effort", "high"],
    ]);
    // They are the worktree's own from then on: a later choice elsewhere leaves them alone.
    expect(choices.choices.get(makeTarget().gitDir)).toEqual([
      { configId: "effort", value: "high" },
      { configId: "model", value: "haiku" },
    ]);

    const { service: other } = setup({ agentChoices, target: { agent: "codex" } });
    const otherAttached = await other.attach(WORKTREE);
    expect(otherAttached.ok && otherAttached.data.session.configOptions[1]?.currentValue).toBe("sonnet");
  });

  it("keeps a worktree's own choices, and a loaded session without any, over the agent's last ones", async () => {
    const agentChoices = new MemoryConfigChoices();
    await agentChoices.write("claude", [{ configId: "model", value: "haiku" }]);
    const choices = new MemoryConfigChoices();
    await choices.write(makeTarget().gitDir, [{ configId: "model", value: "sonnet" }]);
    const { service: chosen } = setup({ agentChoices, choices });
    const chosenAttached = await chosen.attach(WORKTREE);
    expect(chosenAttached.ok && chosenAttached.data.session.configOptions[1]?.currentValue).toBe("sonnet");

    const agent = new FakeAcpAgent();
    agent.history.set("s", []);
    const loaded = setup({ agent, agentChoices, target: { sessionId: "s" } });
    const loadedAttached = await loaded.service.attach(WORKTREE);
    expect(loadedAttached.ok && loadedAttached.data.session.configOptions[1]?.currentValue).toBe("sonnet");
    expect(loaded.choices.choices.size).toBe(0);
  });

  it("follows a chosen option the agent changes on its own, so a reload does not restore a stale value", async () => {
    const { service, agent, choices } = setup({ idleTimeoutMs: 30 });
    await service.attach(WORKTREE);
    await service.setConfigOption(WORKTREE, "mode", "plan");
    // e.g. the plan was approved: the adapter leaves plan mode.
    agent.onPrompt = async (context) => {
      await context.update({
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            type: "select",
            currentValue: "default",
            options: [{ value: "default", name: "d" }],
          },
        ],
      });
      return "end_turn";
    };
    await service.send(WORKTREE, "implement");
    await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");
    expect(choices.choices.get(makeTarget().gitDir)).toEqual([{ configId: "mode", value: "default" }]);

    agent.history.set("session-1", []);
    const attached = await service.attach(WORKTREE);
    expect(attached.ok && attached.data.session.configOptions[0]?.currentValue).toBe("default");
  });

  it("keeps the marker of a turn sent while the previous turn's marker is still being cleared", async () => {
    const clearGate = deferred();
    let clearing = false;
    class SlowClearMarkers extends MemoryTurnMarkers {
      override async clear(gitDir: string): Promise<void> {
        clearing = true;
        await clearGate.promise;
        await super.clear(gitDir);
      }
    }
    const markers = new SlowClearMarkers();
    const { service, agent } = setup({ markers });
    const secondTurn = deferred();
    let prompts = 0;
    agent.onPrompt = async () => {
      prompts += 1;
      if (prompts === 2) await secondTurn.promise;
      return "end_turn";
    };

    await service.send(WORKTREE, "first");
    await until(() => clearing && service.activity(WORKTREE)?.running === false);
    const second = service.send(WORKTREE, "second");
    await Bun.sleep(10);
    clearGate.resolve();
    const sent = await second;

    expect(sent.ok).toBe(true);
    expect(markers.markers.get(makeTarget().gitDir)?.turnId).toBe(turnIdOf(sent));
    secondTurn.resolve();
    await until(() => service.activity(WORKTREE)?.running === false);
    expect(markers.markers.size).toBe(0);
  });

  it("stops an idle adapter and reloads the session on the next message", async () => {
    const { service, agent } = setup({ idleTimeoutMs: 30 });
    await service.send(WORKTREE, "first");
    await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");
    expect(agent.stops).toBe(1);

    agent.history.set("session-1", [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "first" }, messageId: "u1" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong" }, messageId: "m1" },
    ]);
    const epochBefore = service.snapshot(WORKTREE)?.epoch;
    await service.send(WORKTREE, "second");
    await until(() => service.snapshot(WORKTREE)?.session.running === false);
    expect(agent.loads).toEqual(["session-1"]);
    expect(agent.launches).toHaveLength(2);
    const snapshot = service.snapshot(WORKTREE);
    expect(snapshot?.epoch).not.toBe(epochBefore);
    expect(snapshot?.items.map((item) => item.type)).toEqual([
      "user_message",
      "agent_message",
      "user_message",
      "agent_message",
    ]);
  });

  it("shows the chat as it was while its adapter restarts, then the reloaded one", async () => {
    const { service, agent } = setup({ idleTimeoutMs: 30 });
    await service.send(WORKTREE, "first");
    await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");
    const before = service.snapshot(WORKTREE);

    agent.history.set("session-1", [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "first" }, messageId: "u1" },
    ]);
    const gate = deferred();
    agent.loadGate = gate.promise;
    const attaching = service.attach(WORKTREE);
    await until(() => agent.loads.length === 1);
    await Bun.sleep(5);
    const during = service.snapshot(WORKTREE);
    expect(during?.session.adapter).toBe("starting");
    expect(during?.epoch).toBe(before?.epoch ?? "");
    expect(during?.items).toEqual(before?.items ?? []);

    gate.resolve();
    const attached = await attaching;
    expect(attached.ok && attached.data.epoch).not.toBe(before?.epoch ?? "");
    expect(attached.ok && attached.data.items).toMatchObject([{ type: "user_message", text: "first" }]);
  });

  it("keeps the chat in place across an idle stop when the agent can resume its session", async () => {
    const { service, agent, events } = setup({ idleTimeoutMs: 30 });
    agent.canResume = true;
    await service.send(WORKTREE, "first");
    await service.setConfigOption(WORKTREE, "mode", "plan");
    await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");
    const before = service.snapshot(WORKTREE);
    events.length = 0;

    await service.send(WORKTREE, "second");
    await until(() => service.snapshot(WORKTREE)?.items.length === 4);
    expect(agent.resumes).toEqual(["session-1"]);
    expect(agent.loads).toEqual([]);
    expect(agent.prompts.at(-1)).toMatchObject({ text: "second", mode: "plan" });
    // A snapshot would drop the older pages a client loaded.
    expect(events.some((event) => event.type === "snapshot")).toBe(false);
    expect(events).toContainEqual({ type: "session", session: expect.objectContaining({ adapter: "ready" }) });
    const after = service.snapshot(WORKTREE);
    expect(after?.epoch).toBe(before?.epoch ?? "");
    expect(after?.items.slice(0, 2)).toEqual(before?.items ?? []);
  });

  it("reloads the chat when the session does not resume", async () => {
    const { service, agent } = setup({ idleTimeoutMs: 30 });
    agent.canResume = true;
    agent.resumeError = new Error("cannot resume");
    await service.send(WORKTREE, "first");
    await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");
    agent.history.set("session-1", [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "reloaded" }, messageId: "u1" },
    ]);

    const attached = await service.attach(WORKTREE);
    expect(agent.resumes).toEqual(["session-1"]);
    expect(attached.ok && attached.data.items).toMatchObject([{ type: "user_message", text: "reloaded" }]);
  });

  it("reloads the chat after a crash, and shows the cut turn as interrupted once", async () => {
    const { service, agent } = setup({ idleTimeoutMs: 30 });
    agent.canResume = true;
    agent.history.set("session-1", [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "first" }, messageId: "u1" },
    ]);
    agent.onPrompt = () => new Promise(() => {});
    await service.send(WORKTREE, "first");
    await until(() => agent.prompts.length === 1);
    agent.crash();
    await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");

    await service.attach(WORKTREE);
    expect(agent.loads).toEqual(["session-1"]);
    expect(agent.resumes).toEqual([]);
    await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");
    await service.attach(WORKTREE);
    expect(agent.resumes).toEqual(["session-1"]);
    expect(service.snapshot(WORKTREE)?.items.map((item) => item.type)).toEqual(["user_message", "turn_interrupted"]);
  });

  it("starts no adapter for a session stopped while a message to it was on its way", async () => {
    const { service, agent } = setup({ idleTimeoutMs: 20 });
    await service.attach(WORKTREE);
    await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");

    const sending = service.send(WORKTREE, "hi");
    await service.stop(WORKTREE);

    expect((await sending).ok).toBe(false);
    expect(agent.launches).toHaveLength(1);
  });

  it("starts no adapter once the worktree left chat mode, and forgets its session", async () => {
    const agent = new FakeAcpAgent();
    let chat = true;
    const service = new AcpSessionService({
      launch: agent.launcher,
      resolveTarget: async () => (chat ? { ok: true, data: makeTarget() } : { ok: false, status: 409, error: "off" }),
      saveSessionId: async () => {},
      turnMarkers: new MemoryTurnMarkers(),
      configChoices: new MemoryConfigChoices(),
      agentConfigChoices: new MemoryConfigChoices(),
      emitRuntimeEvent: () => {},
      idleTimeoutMs: 20,
    });
    await service.attach(WORKTREE);
    await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");

    chat = false;
    expect((await service.send(WORKTREE, "hi")).ok).toBe(false);
    expect(agent.launches).toHaveLength(1);
    expect(service.snapshot(WORKTREE)).toBeNull();
  });

  it("waits for the previous adapter's processes to exit before starting the next one", async () => {
    const { service, agent } = setup({ idleTimeoutMs: 20 });
    const exited = deferred();
    agent.stopDelay = exited.promise;
    await service.attach(WORKTREE);
    await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");

    const sending = service.send(WORKTREE, "again");
    await Bun.sleep(30);
    expect(agent.launches).toHaveLength(1);
    exited.resolve();
    expect((await sending).ok).toBe(true);
    expect(agent.launches).toHaveLength(2);
  });

  describe("a subagent left working in the background", () => {
    /** A turn that launches a subagent, now on its first step, and ends; `finish` ends the subagent. */
    function launchBackgroundSubagent(agent: FakeAcpAgent): { finish: () => Promise<void> } {
      let update: FakePromptContext["update"] | null = null;
      agent.onPrompt = async (context) => {
        update = context.update;
        await context.update(subagentUpdate({ state: "running" }, "Explore"));
        await context.update(
          { sessionUpdate: "tool_call", toolCallId: "step-1", title: "sleep 8", kind: "execute", status: "pending" },
          SUBAGENT,
        );
        return "end_turn";
      };
      return {
        finish: async () => {
          await update?.({ sessionUpdate: "tool_call_update", toolCallId: "step-1", status: "completed" }, SUBAGENT);
          await update?.(subagentUpdate({ state: "idle", stopReason: "end_turn" }));
        },
      };
    }

    function subagentStatus(service: AcpSessionService): string | undefined {
      return service.snapshot(WORKTREE)?.items.find((item) => item.type === "subagent")?.status;
    }

    it("keeps the adapter up until the subagent ends, then stops it once idle", async () => {
      const { service, agent } = setup({ idleTimeoutMs: 20 });
      const { finish } = launchBackgroundSubagent(agent);
      await service.send(WORKTREE, "go");
      await until(() => service.snapshot(WORKTREE)?.session.running === false);
      await Bun.sleep(80);
      expect(agent.stops).toBe(0);
      expect(subagentStatus(service)).toBe("in_progress");

      await finish();
      await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");
      expect(agent.stops).toBe(1);
      expect(subagentStatus(service)).toBe("completed");
    });

    it("stops running when the adapter is stopped under it", async () => {
      const { service, agent, events } = setup();
      launchBackgroundSubagent(agent);
      await service.send(WORKTREE, "go");
      await until(() => service.snapshot(WORKTREE)?.session.running === false);

      await service.shutdown();

      expect(agent.stops).toBe(1);
      expect(lastItem(events, "subagent")).toMatchObject({ status: "interrupted" });
    });
  });

  describe("work left running in the background", () => {
    it("keeps the adapter up while Claude lists a background task, then stops it once idle", async () => {
      const { spec } = makeTarget();
      const sessionMeta = { claudeCode: { emitRawSDKMessages: [{ type: "system" }] } };
      const { service, agent } = setup({ idleTimeoutMs: 20, target: { spec: { ...spec, sessionMeta } } });
      agent.canResume = true;
      let listTasks = async (_tasks: { task_id: string; ambient?: boolean }[]): Promise<void> => {};
      agent.onPrompt = async ({ client, sessionId }) => {
        listTasks = (tasks) =>
          client.notify("_claude/sdkMessage", {
            sessionId,
            message: { type: "system", subtype: "background_tasks_changed", tasks },
          });
        await listTasks([{ task_id: "build" }, { task_id: "watcher", ambient: true }]);
        return "end_turn";
      };
      await service.send(WORKTREE, "go");
      await until(() => service.snapshot(WORKTREE)?.session.running === false);
      await Bun.sleep(80);
      expect(agent.stops).toBe(0);

      await listTasks([{ task_id: "watcher", ambient: true }]);
      await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");

      // The restarted adapter is asked for its tasks too.
      await service.attach(WORKTREE);
      expect(agent.resumes).toHaveLength(1);
      expect(agent.sessionMetas).toEqual([sessionMeta, sessionMeta]);
    });

    it("keeps the adapter up while pi says it runs background tasks, then stops it once idle", async () => {
      const { service, agent } = setup({ idleTimeoutMs: 20 });
      let tellRunning = async (_running: number): Promise<void> => {};
      agent.onPrompt = async ({ client, sessionId }) => {
        tellRunning = (running) => client.notify("_webmux/background_tasks", { sessionId, running });
        await tellRunning(1);
        return "end_turn";
      };
      await service.send(WORKTREE, "go");
      await until(() => service.snapshot(WORKTREE)?.session.running === false);
      await Bun.sleep(80);
      expect(agent.stops).toBe(0);

      await tellRunning(0);
      await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");
    });

    it("keeps the adapter up while a command outlives its turn, but not for the other calls the turn left", async () => {
      const { service, agent } = setup({ idleTimeoutMs: 20 });
      let endCommand = async (): Promise<void> => {};
      agent.onPrompt = async ({ update }) => {
        await update({
          sessionUpdate: "tool_call",
          toolCallId: "build",
          title: "make",
          kind: "execute",
          status: "in_progress",
        });
        // Codex never ends its wait for a subagent when the turn is cancelled.
        await update({ sessionUpdate: "tool_call", toolCallId: "wait", title: "Wait", status: "in_progress" });
        endCommand = () => update({ sessionUpdate: "tool_call_update", toolCallId: "build", status: "completed" });
        return "end_turn";
      };
      await service.send(WORKTREE, "go");
      await until(() => service.snapshot(WORKTREE)?.session.running === false);
      await Bun.sleep(80);
      expect(agent.stops).toBe(0);

      await endCommand();
      await until(() => service.snapshot(WORKTREE)?.session.adapter === "stopped");
    });
  });

  it("does not stop an adapter while a permission is pending", async () => {
    const { service, agent } = setup({ idleTimeoutMs: 20 });
    const gate = deferred();
    agent.onPrompt = async (context) => {
      await context.client.request("session/request_permission", {
        sessionId: context.sessionId,
        toolCall: { toolCallId: "c", title: "x" },
        options: [{ optionId: "allow", name: "Yes", kind: "allow_once" }],
      });
      await gate.promise;
      return "end_turn";
    };
    await service.send(WORKTREE, "go");
    await until(() => service.snapshot(WORKTREE)?.session.waiting === true);
    await Bun.sleep(80);
    expect(agent.stops).toBe(0);
    gate.resolve();
  });

  it("rebuilds the chat after a restart and marks the turn that was in flight as interrupted", async () => {
    const markers = new MemoryTurnMarkers();
    const agent = new FakeAcpAgent();
    agent.history.set("session-9", [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "touch it" }, messageId: "u1" },
      { sessionUpdate: "tool_call", toolCallId: "c1", title: "touch killed.txt", kind: "execute", status: "pending" },
    ]);
    await markers.write("/repo/.git/worktrees/wt-1", { sessionId: "session-9", turnId: "t-old", startedAt: "x" });
    const { service, events } = setup({ agent, markers, target: { sessionId: "session-9" } });

    const attached = await service.attach(WORKTREE);
    expect(agent.loads).toEqual(["session-9"]);
    expect(agent.loadSystemPrompts).toEqual(["webmux rules"]);
    expect(agent.newSessions).toEqual([]);
    const items = attached.ok ? attached.data.items : [];
    expect(items.map((item) => item.type)).toEqual(["user_message", "tool_call", "turn_interrupted"]);
    expect(items[1]).toMatchObject({ status: "interrupted" });
    // The replay is not streamed item by item: the client gets one snapshot.
    expect(events.filter((event) => event.type === "item")).toEqual([]);
    expect(events.filter((event) => event.type === "snapshot")).toHaveLength(1);

    // "Continue" is a normal message; it replaces the marker.
    const sent = await service.send(WORKTREE, "continue");
    await until(() => service.snapshot(WORKTREE)?.session.running === false);
    expect(sent.ok).toBe(true);
    expect(markers.markers.size).toBe(0);
  });

  it("shows a tool call a replay left open as interrupted even without a turn marker", async () => {
    // e.g. a TUI killed mid-tool: nothing runs once a fresh adapter has loaded the session.
    const agent = new FakeAcpAgent();
    agent.history.set("session-9", [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "build" }, messageId: "u1" },
      { sessionUpdate: "tool_call", toolCallId: "c1", title: "make", kind: "execute", status: "in_progress" },
    ]);
    const { service } = setup({ agent, target: { sessionId: "session-9" } });
    const attached = await service.attach(WORKTREE);
    const items = attached.ok ? attached.data.items : [];
    expect(items.map((item) => item.type)).toEqual(["user_message", "tool_call"]);
    expect(items[1]).toMatchObject({ status: "interrupted" });
  });

  it("falls back to a new session when the saved one no longer loads", async () => {
    const { service, agent } = setup({ target: { sessionId: "gone" } });
    const attached = await service.attach(WORKTREE);
    expect(agent.loads).toEqual(["gone"]);
    expect(attached.ok && attached.data.session.sessionId).toBe("session-1");
  });

  it("on shutdown cancels the turn in flight, kills the adapter and keeps the turn marker", async () => {
    const { service, agent, markers } = setup();
    agent.onPrompt = async (context) => {
      await context.cancelled;
      return "cancelled";
    };
    await service.send(WORKTREE, "long job");
    await until(() => agent.prompts.length === 1);
    await service.shutdown();
    expect(agent.stops).toBe(1);
    expect(markers.markers.get("/repo/.git/worktrees/wt-1")).toMatchObject({ sessionId: "session-1" });
    expect(service.snapshot(WORKTREE)?.session.adapter).toBe("stopped");
  });

  it("reports a launch failure in the snapshot and refuses to send", async () => {
    const service = new AcpSessionService({
      launch: async () => ({ ok: false, error: "claude 2.1.0 is too old for chat" }),
      resolveTarget: async () => ({ ok: true, data: makeTarget() }),
      saveSessionId: async () => {},
      turnMarkers: new MemoryTurnMarkers(),
      configChoices: new MemoryConfigChoices(),
      agentConfigChoices: new MemoryConfigChoices(),
      emitRuntimeEvent: () => {},
    });
    const attached = await service.attach(WORKTREE);
    expect(attached.ok && attached.data.session).toMatchObject({
      adapter: "failed",
      error: "claude 2.1.0 is too old for chat",
    });
    expect(await service.send(WORKTREE, "hi")).toMatchObject({ ok: false, status: 503 });
  });

  it("pages older history", async () => {
    const { service, agent } = setup();
    agent.history.set(
      "s",
      Array.from({ length: 120 }, (_, index) => ({
        sessionUpdate: "user_message_chunk" as const,
        content: { type: "text" as const, text: `m${index}` },
        messageId: `u${index}`,
      })),
    );
    const { service: loaded } = setup({ agent, target: { sessionId: "s" } });
    const attached = await loaded.attach(WORKTREE);
    expect(attached.ok && [attached.data.items.length, attached.data.hasMore, attached.data.items[0]?.seq]).toEqual([
      50,
      true,
      70,
    ]);
    const older = loaded.history(WORKTREE, 70, 60);
    expect(older.ok && [older.data.items.length, older.data.hasMore, older.data.items[0]?.seq]).toEqual([60, true, 10]);
    expect(service.history("other", 0)).toMatchObject({ ok: false, status: 409 });
  });
});

describe("AcpSessionService sendOrKeep", () => {
  function setupFailing(): {
    service: AcpSessionService;
    agent: FakeAcpAgent;
    failure: { target?: string; launch?: string };
  } {
    const agent = new FakeAcpAgent();
    const failure: { target?: string; launch?: string } = {};
    const service = new AcpSessionService({
      launch: async (input, app) =>
        failure.launch ? { ok: false, error: failure.launch } : await agent.launcher(input, app),
      resolveTarget: async () =>
        failure.target ? { ok: false, status: 409, error: failure.target } : { ok: true, data: makeTarget() },
      saveSessionId: async () => {},
      turnMarkers: new MemoryTurnMarkers(),
      configChoices: new MemoryConfigChoices(),
      agentConfigChoices: new MemoryConfigChoices(),
      emitRuntimeEvent: () => {},
    });
    return { service, agent, failure };
  }

  it("sends the message as a turn, keeping nothing", async () => {
    const { service, agent } = setupFailing();
    expect((await service.sendOrKeep(WORKTREE, "fix it")).ok).toBe(true);
    await until(() => agent.prompts.length === 1);
    expect(service.snapshot(WORKTREE)?.session.queued).toEqual([]);
  });

  it("keeps a message the agent could not start for, with the reason, until it is sent again", async () => {
    const { service, agent, failure } = setupFailing();
    failure.launch = "claude is not installed";
    expect((await service.sendOrKeep(WORKTREE, "fix it")).ok).toBe(false);
    const [kept] = service.snapshot(WORKTREE)?.session.queued ?? [];
    expect(kept).toMatchObject({ text: "fix it", sendError: "claude is not installed" });

    failure.launch = "claude is too old";
    expect((await service.sendQueuedNow(WORKTREE, kept?.id ?? "")).ok).toBe(false);
    expect(service.snapshot(WORKTREE)?.session.queued).toEqual([
      { id: kept?.id ?? "", text: "fix it", sendError: "claude is too old" },
    ]);

    failure.launch = undefined;
    expect((await service.sendQueuedNow(WORKTREE, kept?.id ?? "")).ok).toBe(true);
    await until(() => agent.prompts.length === 1);
    expect(agent.prompts[0]?.text).toBe("fix it");
    expect(service.snapshot(WORKTREE)?.session.queued).toEqual([]);
  });

  it("keeps a message sent before the worktree could chat, and shows it once the chat opens", async () => {
    const { service, agent, failure } = setupFailing();
    failure.target = "Profile is missing: default";
    expect((await service.sendOrKeep(WORKTREE, "fix it")).ok).toBe(false);
    expect(service.snapshot(WORKTREE)).toBeNull();

    failure.target = undefined;
    const attached = await service.attach(WORKTREE);
    expect(attached.ok && attached.data.session.queued).toMatchObject([
      { text: "fix it", sendError: "Profile is missing: default" },
    ]);
    expect(agent.prompts).toEqual([]);
  });
});

describe("AcpSessionService steer and queue", () => {
  /** An agent whose prompts each run until released (in order) or cancelled. */
  function gatedAgent(steering: boolean): { agent: FakeAcpAgent; release: () => void } {
    const agent = new FakeAcpAgent();
    agent.steering = steering;
    const gates: Array<() => void> = [];
    agent.onPrompt = async (context) => {
      let release = (): void => {};
      const released = new Promise<"end_turn">((resolve) => {
        release = () => resolve("end_turn");
      });
      gates.push(release);
      const cancelled = context.cancelled.then(() => {
        gates.splice(gates.indexOf(release), 1);
        return "cancelled" as const;
      });
      return await Promise.race([released, cancelled]);
    };
    return { agent, release: () => gates.shift()?.() };
  }

  function session(service: AcpSessionService): NonNullable<ReturnType<AcpSessionService["snapshot"]>>["session"] {
    const snapshot = service.snapshot(WORKTREE);
    if (!snapshot) throw new Error("no session");
    return snapshot.session;
  }

  function userMessages(service: AcpSessionService): Array<[string, string | null]> {
    return (service.snapshot(WORKTREE)?.items ?? []).flatMap((item) =>
      item.type === "user_message" ? [[item.text, item.turnId] satisfies [string, string | null]] : [],
    );
  }

  it("steers a message into the running turn when the adapter supports it", async () => {
    const { agent, release } = gatedAgent(true);
    const { service } = setup({ agent });
    const first = await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    expect(session(service).canSteer).toBe(true);

    const steered = await service.send(WORKTREE, "also check the tests");
    expect(steered).toEqual({
      ok: true,
      data: { delivery: "steered", sessionId: "session-1", turnId: turnIdOf(first) },
    });
    expect(agent.steers).toEqual(["also check the tests"]);
    expect(userMessages(service)).toEqual([
      ["work", turnIdOf(first)],
      ["also check the tests", turnIdOf(first)],
    ]);
    expect(session(service)).toMatchObject({ running: true, queued: [] });

    release();
    await until(() => !session(service).running);
    expect(agent.prompts.map((prompt) => prompt.text)).toEqual(["work"]);
  });

  it("queues a message when the adapter cannot steer, and sends it as the next turn", async () => {
    const { agent, release } = gatedAgent(false);
    const { service, runtimeEvents } = setup({ agent });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);

    const queued = await service.send(WORKTREE, "then this");
    expect(queued.ok && queued.data.delivery).toBe("queued");
    expect(session(service).queued.map((message) => message.text)).toEqual(["then this"]);
    expect(await service.send(WORKTREE, "x", "steer")).toMatchObject({ ok: false, status: 409 });

    release();
    await until(() => agent.prompts.length === 2);
    expect(agent.prompts[1]?.text).toBe("then this");
    expect(session(service)).toMatchObject({ running: true, queued: [], queuePaused: false });
    const [first, second] = userMessages(service);
    expect(second?.[0]).toBe("then this");
    expect(second?.[1]).not.toBe(first?.[1]);

    release();
    await until(() => !session(service).running);
    // One stop, after the queue drained: the turn in between was not reported as finished.
    expect(runtimeEvents.map((event) => event.type)).toEqual([
      "agent_status_changed",
      "agent_status_changed",
      "agent_stopped",
    ]);
  });

  it("queues on request even when the adapter can steer", async () => {
    const { agent, release } = gatedAgent(true);
    const { service } = setup({ agent });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    const queued = await service.send(WORKTREE, "later", "queue");
    expect(queued.ok && queued.data.delivery).toBe("queued");
    expect(agent.steers).toEqual([]);
    release();
    await until(() => agent.prompts.length === 2);
    release();
  });

  it("queues a steer the adapter could not take, ahead of the messages already queued", async () => {
    const { agent, release } = gatedAgent(true);
    const { service } = setup({ agent });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    await service.send(WORKTREE, "queued first", "queue");
    agent.steerOutcome = "promptRequired";

    const late = await service.send(WORKTREE, "too late");
    expect(late.ok && late.data.delivery).toBe("queued");
    expect(session(service).queued.map((message) => message.text)).toEqual(["too late", "queued first"]);
    expect(userMessages(service).map(([text]) => text)).toEqual(["work"]);

    release();
    await until(() => agent.prompts.length === 2);
    expect(agent.prompts[1]?.text).toBe("too late");
    release();
    await until(() => agent.prompts.length === 3);
    release();
  });

  it("holds the queue after the user stops the turn, until the next message the user sends", async () => {
    const { agent, release } = gatedAgent(false);
    const { service } = setup({ agent });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    await service.send(WORKTREE, "queued");

    await service.cancel(WORKTREE);
    await until(() => !session(service).running);
    await Bun.sleep(10);
    expect(agent.prompts).toHaveLength(1);
    expect(session(service)).toMatchObject({ queuePaused: true, lastStopReason: "cancelled" });

    const sent = await service.send(WORKTREE, "do this instead");
    expect(sent.ok && sent.data.delivery).toBe("started");
    expect(session(service).queuePaused).toBe(false);
    await until(() => agent.prompts.length === 2);
    release();
    await until(() => agent.prompts.length === 3);
    expect(agent.prompts.map((prompt) => prompt.text)).toEqual(["work", "do this instead", "queued"]);
    release();
  });

  it("edits, cancels and sends queued messages now", async () => {
    const { agent, release } = gatedAgent(true);
    const { service, events } = setup({ agent });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    const queue = async (text: string): Promise<string> => {
      const sent = await service.send(WORKTREE, text, "queue");
      return sent.ok && sent.data.delivery === "queued" ? sent.data.queuedId : "";
    };
    const a = await queue("a");
    const b = await queue("b");
    const c = await queue("c");

    expect(service.editQueued(WORKTREE, a, "a, edited")).toEqual({ ok: true, data: null });
    expect(service.cancelQueued(WORKTREE, b)).toEqual({ ok: true, data: null });
    expect(service.cancelQueued(WORKTREE, b)).toMatchObject({ ok: false, status: 404 });
    expect(service.editQueued(WORKTREE, "nope", "x")).toMatchObject({ ok: false, status: 404 });
    const lastSession = events.findLast((event) => event.type === "session");
    expect(lastSession?.type === "session" && lastSession.session.queued.map((message) => message.text)).toEqual([
      "a, edited",
      "c",
    ]);

    const now = await service.sendQueuedNow(WORKTREE, c);
    expect(now.ok && now.data.delivery).toBe("steered");
    expect(agent.steers).toEqual(["c"]);
    expect(session(service).queued.map((message) => message.text)).toEqual(["a, edited"]);
    expect(await service.sendQueuedNow(WORKTREE, c)).toMatchObject({ ok: false, status: 404 });

    release();
    await until(() => agent.prompts.length === 2);
    expect(agent.prompts[1]?.text).toBe("a, edited");
    release();
  });

  it("sends a held queued message now as a new turn, which releases the rest of the queue", async () => {
    const { agent, release } = gatedAgent(false);
    const { service } = setup({ agent });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    const first = await service.send(WORKTREE, "one");
    await service.send(WORKTREE, "two");
    expect(
      await service.sendQueuedNow(WORKTREE, first.ok && first.data.delivery === "queued" ? first.data.queuedId : ""),
    ).toMatchObject({ ok: false, status: 409 });
    await service.cancel(WORKTREE);
    await until(() => !session(service).running && session(service).queuePaused);

    const now = await service.sendQueuedNow(
      WORKTREE,
      first.ok && first.data.delivery === "queued" ? first.data.queuedId : "",
    );
    expect(now.ok && now.data.delivery).toBe("started");
    expect(session(service)).toMatchObject({ queuePaused: false });
    await until(() => agent.prompts.length === 2);
    release();
    await until(() => agent.prompts.length === 3);
    expect(agent.prompts.map((prompt) => prompt.text)).toEqual(["work", "one", "two"]);
    release();
  });

  function queuedIdOf(sent: Awaited<ReturnType<AcpSessionService["send"]>>): string {
    return sent.ok && sent.data.delivery === "queued" ? sent.data.queuedId : "";
  }

  it("reports no stop when a steer answered after the turn ended starts the next turn", async () => {
    const clearGate = deferred();
    let clearing = false;
    class SlowClearMarkers extends MemoryTurnMarkers {
      override async clear(gitDir: string): Promise<void> {
        clearing = true;
        await clearGate.promise;
        await super.clear(gitDir);
      }
    }
    const { agent, release } = gatedAgent(true);
    const { service, runtimeEvents } = setup({ agent, markers: new SlowClearMarkers() });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    const steerGate = deferred();
    agent.steerGate = steerGate.promise;
    const late = service.send(WORKTREE, "too late");
    await Bun.sleep(5);

    // The turn ends while the steer is in flight; its marker clear is still pending when the adapter
    // answers the steer `promptRequired`, so the steer drains into the next turn first.
    release();
    await until(() => clearing);
    steerGate.resolve();
    expect(queuedIdOf(await late)).not.toBe("");
    await until(() => session(service).activeTurnId !== null);
    clearGate.resolve();
    await until(() => agent.prompts.length === 2);
    await Bun.sleep(10);

    expect(agent.prompts[1]?.text).toBe("too late");
    expect(session(service)).toMatchObject({ running: true, queued: [] });
    expect(runtimeEvents.at(-1)).toEqual({ type: "agent_status_changed", worktreeId: WORKTREE, lifecycle: "running" });
    expect(runtimeEvents.some((event) => event.type === "agent_stopped")).toBe(false);
    release();
    await until(() => runtimeEvents.at(-1)?.type === "agent_stopped");
  });

  it("drains a steer the adapter rejected after the turn had ended", async () => {
    const { agent, release } = gatedAgent(true);
    const { service } = setup({ agent });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    const steerGate = deferred();
    agent.steerGate = steerGate.promise;
    const late = service.send(WORKTREE, "too late");
    await Bun.sleep(5);
    release();
    await until(() => !session(service).running);

    steerGate.resolve();
    expect(queuedIdOf(await late)).not.toBe("");
    await until(() => agent.prompts.length === 2);
    expect(agent.prompts[1]?.text).toBe("too late");
    expect(session(service).queued).toEqual([]);
    release();
  });

  it("keeps a steer rejected after a stopped turn in the held queue", async () => {
    const { agent } = gatedAgent(true);
    const { service } = setup({ agent });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    const steerGate = deferred();
    agent.steerGate = steerGate.promise;
    const late = service.send(WORKTREE, "too late");
    await Bun.sleep(5);
    await service.cancel(WORKTREE);
    await until(() => !session(service).running);

    steerGate.resolve();
    expect(queuedIdOf(await late)).not.toBe("");
    await Bun.sleep(10);
    expect(agent.prompts).toHaveLength(1);
    expect(session(service)).toMatchObject({ running: false, queuePaused: true });
    expect(session(service).queued.map((message) => message.text)).toEqual(["too late"]);
  });

  it("holds the queue when the user stops a turn that ends normally anyway", async () => {
    const agent = new FakeAcpAgent();
    const turnEnd = deferred();
    // The turn ends `end_turn` whatever the cancel: it raced the Stop.
    agent.onPrompt = async () => {
      await turnEnd.promise;
      return "end_turn";
    };
    const { service, runtimeEvents } = setup({ agent });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    await service.send(WORKTREE, "queued");

    expect(await service.cancel(WORKTREE)).toEqual({ ok: true, data: { cancelled: true } });
    turnEnd.resolve();
    await until(() => !session(service).running);
    await Bun.sleep(10);
    expect(agent.prompts).toHaveLength(1);
    expect(session(service)).toMatchObject({ queuePaused: true, lastStopReason: "end_turn" });
    expect(runtimeEvents.at(-1)?.type).toBe("agent_stopped");
  });

  it("returns 502 when the steer request fails, and puts a message sent now back where it was", async () => {
    const { agent, release } = gatedAgent(true);
    const { service } = setup({ agent });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    const a = queuedIdOf(await service.send(WORKTREE, "a", "queue"));
    const b = queuedIdOf(await service.send(WORKTREE, "b", "queue"));
    const c = queuedIdOf(await service.send(WORKTREE, "c", "queue"));
    agent.steerError = new Error("boom");

    expect(await service.send(WORKTREE, "direct")).toMatchObject({ ok: false, status: 502 });
    expect(session(service).queued.map((message) => message.text)).toEqual(["a", "b", "c"]);
    expect(await service.sendQueuedNow(WORKTREE, b)).toMatchObject({ ok: false, status: 502 });
    expect(session(service).queued).toEqual([
      { id: a, text: "a" },
      { id: b, text: "b" },
      { id: c, text: "c" },
    ]);
    release();
    await until(() => agent.prompts.length === 2);
    release();
  });

  it("keeps the drained turn's marker when the ended turn's marker is cleared", async () => {
    const { agent, release } = gatedAgent(false);
    const markers = new MemoryTurnMarkers();
    const { service } = setup({ agent, markers });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    await service.send(WORKTREE, "next");
    release();
    await until(() => agent.prompts.length === 2);
    await Bun.sleep(10);

    const next = session(service).activeTurnId;
    expect(next).not.toBeNull();
    expect(markers.markers.get(makeTarget().gitDir)?.turnId).toBe(next ?? "");
    release();
    await until(() => markers.markers.size === 0);
  });

  it("sends a subagent's held text before the queued turn that drains at the turn's end", async () => {
    const agent = new FakeAcpAgent();
    let release: () => void = () => {};
    agent.onPrompt = async (context) => {
      if (agent.prompts.length > 1) return "end_turn";
      await context.update(subagentUpdate({ state: "running" }, "Look"));
      await context.update(
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "found it" }, messageId: "m1" },
        SUBAGENT,
      );
      return await new Promise<"end_turn">((resolve) => {
        release = () => resolve("end_turn");
      });
    };
    const { service, events } = setup({ agent });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    await service.send(WORKTREE, "next", "queue");
    release();
    await until(() => agent.prompts.length === 2 && !session(service).running);

    const order = events.flatMap((event) =>
      event.type === "subagent_item" && event.item.type === "agent_message"
        ? [`subagent:${event.item.text}`]
        : event.type === "item" && event.item.type === "user_message"
          ? [`user:${event.item.text}`]
          : [],
    );
    expect(order).toEqual(["user:work", "subagent:found it", "user:next"]);
  });

  it("ends a drained turn that could not start as a failed turn, holding the rest of the queue", async () => {
    let writes = 0;
    class FailingSecondWrite extends MemoryTurnMarkers {
      override async write(gitDir: string, marker: AcpTurnMarker): Promise<void> {
        writes += 1;
        if (writes === 2) throw new Error("disk full");
        await super.write(gitDir, marker);
      }
    }
    const { agent, release } = gatedAgent(false);
    const { service, runtimeEvents } = setup({ agent, markers: new FailingSecondWrite() });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    await service.send(WORKTREE, "next");
    await service.send(WORKTREE, "after");
    release();
    await until(() => runtimeEvents.at(-1)?.type === "runtime_error");

    expect(agent.prompts).toHaveLength(1);
    expect(session(service)).toMatchObject({ running: false, activeTurnId: null, queuePaused: true });
    expect(session(service).queued.map((message) => message.text)).toEqual(["after"]);
  });

  it("refuses to queue past the queue's capacity", async () => {
    const { agent, release } = gatedAgent(false);
    const { service } = setup({ agent });
    await service.send(WORKTREE, "work");
    await until(() => agent.prompts.length === 1);
    for (let index = 0; index < MAX_QUEUED_MESSAGES; index += 1) {
      expect(queuedIdOf(await service.send(WORKTREE, `m${index}`))).not.toBe("");
    }
    expect(await service.send(WORKTREE, "one too many")).toMatchObject({ ok: false, status: 409 });
    expect(session(service).queued).toHaveLength(MAX_QUEUED_MESSAGES);
    service.cancelQueued(WORKTREE, session(service).queued[0]?.id ?? "");
    release();
  });
});

describe("AcpSessionService new, resumed and listed sessions", () => {
  it("starts a new session in place of the open one: turn cancelled, queue dropped, choices kept, snapshot replaced", async () => {
    const { service, agent, markers, runtimeEvents, savedSessionIds, events } = setup();
    await service.attach(WORKTREE);
    await service.setConfigOption(WORKTREE, "model", "haiku");
    let cancelled = false;
    agent.onPrompt = async (context) => {
      await context.cancelled;
      cancelled = true;
      return "cancelled";
    };
    await service.send(WORKTREE, "long job");
    await service.send(WORKTREE, "next", "queue");
    await until(() => agent.prompts.length === 1);
    const oldEpoch = service.snapshot(WORKTREE)?.epoch;

    const reopened = await service.newSession(WORKTREE);
    expect(reopened.ok).toBe(true);
    const snapshot = reopened.ok ? reopened.data : null;
    expect(snapshot?.session).toMatchObject({ sessionId: "session-2", adapter: "ready", running: false, queued: [] });
    expect(snapshot?.items).toEqual([]);
    expect(snapshot?.epoch).not.toBe(oldEpoch);
    expect(snapshot?.session.configOptions.find((option) => option.id === "model")?.currentValue).toBe("haiku");
    expect(events.at(-1)).toMatchObject({ type: "snapshot", snapshot: { session: { sessionId: "session-2" } } });
    expect(savedSessionIds).toEqual(["session-1", "session-2"]);
    expect(agent.loads).toEqual([]);
    expect(markers.markers.size).toBe(0);
    expect(runtimeEvents.at(-1)).toMatchObject({ type: "agent_stopped" });
    await until(() => cancelled);

    // The new session is the one a later start loads.
    agent.onPrompt = async () => "end_turn";
    await service.send(WORKTREE, "hi");
    await until(() => service.snapshot(WORKTREE)?.session.running === false);
    expect(agent.prompts.at(-1)).toMatchObject({ sessionId: "session-2", text: "hi" });
    expect(agent.prompts.map((prompt) => prompt.text)).not.toContain("next");
  });

  it("resumes a past session by id and saves it as the worktree's conversation", async () => {
    const { service, agent, savedSessionIds } = setup();
    agent.history.set("session-7", [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "earlier" }, messageId: "u1" },
    ]);
    await service.attach(WORKTREE);
    const resumed = await service.resumeSession(WORKTREE, "session-7");
    expect(resumed.ok && resumed.data.session).toMatchObject({ sessionId: "session-7", adapter: "ready" });
    expect(resumed.ok && resumed.data.items.map((item) => item.type)).toEqual(["user_message"]);
    expect(agent.loads).toEqual(["session-7"]);
    expect(savedSessionIds).toEqual(["session-1", "session-7"]);
  });

  it("refuses a session that does not load, without a new session, and goes back to the open one", async () => {
    const { service, agent, savedSessionIds } = setup();
    await service.attach(WORKTREE);
    agent.history.set("session-1", []);
    const resumed = await service.resumeSession(WORKTREE, "gone");
    expect(resumed).toMatchObject({ ok: false, status: 502 });
    expect(!resumed.ok && resumed.error).toContain("Could not resume session gone");
    expect(agent.loads).toEqual(["gone", "session-1"]);
    expect(agent.newSessions).toHaveLength(1);
    expect(savedSessionIds).toEqual(["session-1", "session-1"]);
    expect(service.snapshot(WORKTREE)?.session).toMatchObject({ sessionId: "session-1", adapter: "ready" });
  });

  it("resuming the open session changes nothing", async () => {
    const { service, agent } = setup();
    await service.attach(WORKTREE);
    const resumed = await service.resumeSession(WORKTREE, "session-1");
    expect(resumed.ok && resumed.data.session.sessionId).toBe("session-1");
    expect(agent.launches).toHaveLength(1);
    expect(agent.loads).toEqual([]);
  });

  it("lists no sessions when the agent does not advertise session/list", async () => {
    const { service, agent } = setup();
    expect(await service.listSessions(WORKTREE)).toEqual({ ok: true, data: { supported: false, sessions: [] } });
    expect(agent.listCalls).toEqual([]);
  });

  it("lists the worktree directory's sessions over every page, newest first, the open one flagged", async () => {
    const { service, agent } = setup();
    agent.listPageSize = 2;
    agent.listedSessions = [
      { sessionId: "old", cwd: "/repo/wt-1", title: "Old", updatedAt: "2026-01-01T00:00:00Z" },
      { sessionId: "undated", cwd: "/repo/wt-1" },
      { sessionId: "elsewhere", cwd: "/repo/other", updatedAt: "2026-12-01T00:00:00Z" },
      { sessionId: "session-1", cwd: "/repo/wt-1", title: "Now", updatedAt: "2026-06-01T00:00:00Z" },
    ];
    const listed = await service.listSessions(WORKTREE);
    expect(listed).toEqual({
      ok: true,
      data: {
        supported: true,
        sessions: [
          { sessionId: "session-1", title: "Now", updatedAt: "2026-06-01T00:00:00Z", current: true },
          { sessionId: "old", title: "Old", updatedAt: "2026-01-01T00:00:00Z", current: false },
          { sessionId: "undated", title: null, updatedAt: null, current: false },
        ],
      },
    });
    expect(agent.listCalls).toEqual([
      { cwd: "/repo/wt-1", cursor: null },
      { cwd: "/repo/wt-1", cursor: "2" },
    ]);
  });
});
