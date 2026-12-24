import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { RequestError } from "@agentclientprotocol/sdk";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { chunkText, faux, newSession, prompt, tempCwd, useClients } from "./helpers";

const PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const client = useClients();

describe("initialize", () => {
  test("advertises sessions, images and the steering extension", async () => {
    const test = await client();
    const response = await test.connection.agent.request("initialize", { protocolVersion: 1 });
    expect(response.protocolVersion).toBe(1);
    expect(response._meta).toEqual({ steering: { supported: true } });
    expect(response.agentCapabilities).toEqual({
      loadSession: true,
      promptCapabilities: { image: true },
      sessionCapabilities: { list: {}, resume: {}, close: {}, systemPrompt: {} },
    });
  });
});

describe("prompt", () => {
  test("streams the thinking and the answer of one message, with the appended system prompt", async () => {
    const test = await client();
    const { sessionId, configOptions } = await newSession(test, tempCwd(), "WEBMUX SYSTEM MARKER");
    expect(configOptions).toEqual([
      expect.objectContaining({ id: "model", category: "model", currentValue: "faux/faux-1" }),
      expect.objectContaining({ id: "thought_level", category: "thought_level", currentValue: "medium" }),
    ]);
    let systemPrompt = "";
    faux().setResponses([
      (context) => {
        systemPrompt = JSON.stringify(context.messages);
        return fauxAssistantMessage([fauxThinking("Let me think."), fauxText("Hello there.")]);
      },
    ]);

    expect(await prompt(test, sessionId, "hi")).toEqual({ stopReason: "end_turn" });

    expect(systemPrompt).toContain("WEBMUX SYSTEM MARKER");
    const thoughts = test.updatesOf(sessionId, "agent_thought_chunk");
    const answer = test.updatesOf(sessionId, "agent_message_chunk");
    expect(chunkText(thoughts)).toBe("Let me think.");
    expect(chunkText(answer)).toBe("Hello there.");
    expect(answer[0]?.messageId).toBeString();
    expect(thoughts[0]?.messageId).toBe(answer[0]?.messageId ?? "");
  });

  test("passes images to pi", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    let userContent = "";
    faux().setResponses([
      (context) => {
        userContent = JSON.stringify(context.messages.filter((message) => message.role === "user"));
        return fauxAssistantMessage("seen");
      },
    ]);
    await test.connection.agent.request("session/prompt", {
      sessionId,
      prompt: [
        { type: "text", text: "what is this?" },
        { type: "image", mimeType: "image/png", data: PIXEL_PNG },
      ],
    });
    expect(userContent).toContain("what is this?");
    expect(userContent).toContain('"type":"image"');
  });

  test("runs bash and edit with pi's tools: terminal output, exit, locations and diff", async () => {
    const test = await client();
    const cwd = tempCwd();
    await Bun.write(join(cwd, "math.ts"), "export const one = 1;\n");
    const { sessionId } = await newSession(test, cwd);
    faux().setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "printf 'out\\n'; exit 3" }, { id: "bash-1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "edit",
            { path: "math.ts", edits: [{ oldText: "one = 1", newText: "one = 2" }] },
            { id: "edit-1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);

    expect(await prompt(test, sessionId, "go")).toEqual({ stopReason: "end_turn" });

    const calls = test.updatesOf(sessionId, "tool_call");
    const bashUpdates = test
      .updatesOf(sessionId, "tool_call_update")
      .filter((update) => update.toolCallId === "bash-1");
    expect(calls.find((call) => call.toolCallId === "bash-1")).toMatchObject({
      kind: "execute",
      content: [{ type: "terminal", terminalId: "bash-1" }],
      _meta: { terminal_info: { terminal_id: "bash-1", cwd } },
    });
    expect(bashUpdates.find((update) => update.status === "in_progress" && update.title)?.title).toBe(
      "printf 'out\\n'; exit 3",
    );
    const output = bashUpdates.map((update) => {
      const meta = update._meta?.terminal_output;
      return meta && typeof meta === "object" && "data" in meta ? String(meta.data) : "";
    });
    expect(output.join("")).toContain("out\n");
    expect(bashUpdates.at(-1)).toMatchObject({
      status: "failed",
      _meta: { terminal_exit: { terminal_id: "bash-1", exit_code: 3, signal: null } },
    });

    expect(calls.find((call) => call.toolCallId === "edit-1")).toMatchObject({ kind: "edit", title: "edit" });
    const editUpdates = test
      .updatesOf(sessionId, "tool_call_update")
      .filter((update) => update.toolCallId === "edit-1");
    expect(editUpdates.find((update) => update.status === "in_progress")?.locations).toEqual([
      { path: join(cwd, "math.ts") },
    ]);
    expect(editUpdates.at(-1)).toMatchObject({
      status: "completed",
      locations: [{ path: join(cwd, "math.ts"), line: 1 }],
      content: [
        {
          type: "diff",
          path: join(cwd, "math.ts"),
          oldText: "export const one = 1;\n",
          newText: "export const one = 2;\n",
        },
      ],
    });
  });

  test("reports the context usage after each message", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    faux().setResponses([fauxAssistantMessage("hello")]);
    await prompt(test, sessionId, "hi");
    const usage = test.updatesOf(sessionId, "usage_update").at(-1);
    expect(usage?.size).toBe(100_000);
    expect(usage?.used).toBeGreaterThan(0);
    // The faux provider bills nothing, so there is no cost to report.
    expect(usage?.cost).toBeUndefined();
  });

  test("fails the prompt when the model fails", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    faux().setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "provider exploded" })]);
    const error = await prompt(test, sessionId, "hi").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RequestError);
    expect(String(error)).toContain("provider exploded");
  });
});

describe("cancel", () => {
  test("aborts the running tool and ends the turn cancelled", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    faux().setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" }, { id: "sleep-1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("never"),
    ]);
    const running = prompt(test, sessionId, "sleep");
    await test.waitFor((update) => update.sessionUpdate === "tool_call_update" && update.status === "in_progress");
    const startedAt = Date.now();
    await test.connection.agent.notify("session/cancel", { sessionId });
    expect(await running).toEqual({ stopReason: "cancelled" });
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    const last = test
      .updatesOf(sessionId, "tool_call_update")
      .filter((update) => update.toolCallId === "sleep-1")
      .at(-1);
    expect(last?.status).toBe("failed");
    expect(chunkText(test.updatesOf(sessionId, "agent_message_chunk"))).not.toContain("never");
  });

  test("cancels the prompts waiting behind the running one", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    faux().setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" }, { id: "sleep-2" })], {
        stopReason: "toolUse",
      }),
    ]);
    const first = prompt(test, sessionId, "first");
    const second = prompt(test, sessionId, "second");
    await test.waitFor((update) => update.sessionUpdate === "tool_call_update" && update.status === "in_progress");
    await test.connection.agent.notify("session/cancel", { sessionId });
    expect(await first).toEqual({ stopReason: "cancelled" });
    expect(await second).toEqual({ stopReason: "cancelled" });
  });
});

describe("steering", () => {
  test("injects a message into the running turn, and asks for a prompt once it is over", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    let sawSteer = false;
    faux().setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 1" }, { id: "sleep-3" })], {
        stopReason: "toolUse",
      }),
      (context) => {
        sawSteer = JSON.stringify(context.messages).includes("also say bye");
        return fauxAssistantMessage("bye");
      },
    ]);
    const running = prompt(test, sessionId, "wait");
    await test.waitFor((update) => update.sessionUpdate === "tool_call_update" && update.status === "in_progress");
    const steer = (): Promise<unknown> =>
      test.connection.agent.request("_session/steering", {
        sessionId,
        prompt: [{ type: "text", text: "also say bye" }],
        _meta: { steering: { idleBehavior: "promptRequired" } },
      });
    expect(await steer()).toEqual({ outcome: "injected" });
    expect(await running).toEqual({ stopReason: "end_turn" });
    expect(sawSteer).toBe(true);
    expect(await steer()).toEqual({ outcome: "promptRequired", reason: "noRunningTurn" });
  });
});

describe("config options", () => {
  test("switches the model and the thinking level", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    const set = (
      configId: string,
      value: string,
    ): Promise<{ configOptions: { id: string; currentValue?: unknown }[] }> =>
      test.connection.agent.request("session/set_config_option", { sessionId, configId, value });

    const thinking = await set("thought_level", "high");
    expect(thinking.configOptions.find((option) => option.id === "thought_level")?.currentValue).toBe("high");

    const model = await set("model", "faux/faux-2");
    expect(model.configOptions.find((option) => option.id === "model")?.currentValue).toBe("faux/faux-2");
    await test.waitFor((update) => update.sessionUpdate === "usage_update" && update.size === 50_000);

    await expect(set("model", "faux/nope")).rejects.toThrow("Unknown model");
    await expect(set("color", "blue")).rejects.toThrow("Unknown config option");
  });
});

describe("sessions", () => {
  test("asks for a login instead of opening a session pi has no model for", async () => {
    const test = await client({ loggedIn: false });
    await expect(newSession(test)).rejects.toMatchObject({ code: RequestError.authRequired().code });
  });

  test("replays a stored session on load, and lists it", async () => {
    const cwd = tempCwd();
    await Bun.write(join(cwd, "notes.txt"), "a\n");
    const first = await client();
    const { sessionId } = await newSession(first, cwd);
    faux().setResponses([
      fauxAssistantMessage(
        [
          fauxThinking("Reading."),
          fauxText("Looking."),
          fauxToolCall("bash", { command: "cat notes.txt" }, { id: "cat-1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("edit", { path: "notes.txt", edits: [{ oldText: "a", newText: "b" }] }, { id: "ed-1" })],
        {
          stopReason: "toolUse",
        },
      ),
      fauxAssistantMessage("All done."),
    ]);
    await prompt(first, sessionId, "update the notes");
    await first.connection.agent.request("session/close", { sessionId });

    const second = await client();
    const listed = await second.connection.agent.request("session/list", { cwd });
    expect(listed.sessions).toEqual([
      expect.objectContaining({ sessionId, cwd, title: "update the notes", updatedAt: expect.any(String) }),
    ]);

    const loaded = await second.connection.agent.request("session/load", { sessionId, cwd, mcpServers: [] });
    expect(loaded.configOptions?.map((option) => option.id)).toEqual(["model", "thought_level"]);
    const replay = second.updates.filter((notification) => notification.sessionId === sessionId).map((n) => n.update);
    expect(replay.map((update) => update.sessionUpdate)).toEqual([
      "user_message_chunk",
      "agent_thought_chunk",
      "agent_message_chunk",
      "tool_call",
      "tool_call_update",
      "tool_call",
      "tool_call_update",
      "agent_message_chunk",
    ]);
    expect(chunkText(second.updatesOf(sessionId, "user_message_chunk"))).toBe("update the notes");
    expect(chunkText(second.updatesOf(sessionId, "agent_message_chunk"))).toBe("Looking.All done.");
    const [bash, edit] = second.updatesOf(sessionId, "tool_call");
    expect(bash).toMatchObject({ toolCallId: "cat-1", kind: "execute", status: "completed", title: "cat notes.txt" });
    expect(edit).toMatchObject({
      toolCallId: "ed-1",
      kind: "edit",
      status: "completed",
      locations: [{ path: join(cwd, "notes.txt") }],
      rawInput: { path: "notes.txt", edits: [{ oldText: "a", newText: "b" }] },
    });
    expect(second.updatesOf(sessionId, "tool_call_update")[0]?._meta).toEqual({
      terminal_output: { terminal_id: "cat-1", data: "a\n" },
      terminal_exit: { terminal_id: "cat-1", exit_code: 0, signal: null },
    });
    expect(second.updatesOf(sessionId, "tool_call_update")[1]?.content).toEqual([
      { type: "diff", path: join(cwd, "notes.txt"), oldText: "a\n", newText: "b\n" },
    ]);

    faux().setResponses([fauxAssistantMessage("Still here.")]);
    expect(await prompt(second, sessionId, "again")).toEqual({ stopReason: "end_turn" });
    await second.connection.agent.request("session/close", { sessionId });
  });

  test("resumes a stored session without its history, which the model still has", async () => {
    const cwd = tempCwd();
    const first = await client();
    const { sessionId } = await newSession(first, cwd);
    faux().setResponses([fauxAssistantMessage("Hello.")]);
    await prompt(first, sessionId, "remember this");
    await first.connection.agent.request("session/close", { sessionId });

    const second = await client();
    const resumed = await second.connection.agent.request("session/resume", { sessionId, cwd, mcpServers: [] });
    expect(resumed.configOptions?.map((option) => option.id)).toEqual(["model", "thought_level"]);
    let sent = "";
    faux().setResponses([
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage("Still here.");
      },
    ]);
    expect(await prompt(second, sessionId, "again")).toEqual({ stopReason: "end_turn" });
    expect(sent).toContain("remember this");
    expect(second.updatesOf(sessionId, "user_message_chunk")).toEqual([]);
    expect(chunkText(second.updatesOf(sessionId, "agent_message_chunk"))).toBe("Still here.");
    await second.connection.agent.request("session/close", { sessionId });
  });

  test("refuses to load a session pi does not have", async () => {
    const test = await client();
    const loading = test.connection.agent.request("session/load", {
      sessionId: "019b0000-0000-7000-8000-000000000000",
      cwd: tempCwd(),
      mcpServers: [],
    });
    await expect(loading).rejects.toThrow("Resource not found");
  });
});
