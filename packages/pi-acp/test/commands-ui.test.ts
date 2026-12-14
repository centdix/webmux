import { describe, expect, test } from "bun:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { type TestClient, chunkText, faux, newSession, prompt, tempCwd, useClients } from "./helpers";

const client = useClients();

function notices(test: TestClient, sessionId: string): { text: string; notice: unknown }[] {
  return test
    .updatesOf(sessionId, "agent_message_chunk")
    .filter((update) => update._meta?.webmux)
    .map((update) => ({ text: chunkText([update]), notice: (update._meta?.webmux as { notice: unknown }).notice }));
}

function isCommands(update: SessionUpdate): boolean {
  return update.sessionUpdate === "available_commands_update";
}

describe("commands", () => {
  test("offers /compact, the extension commands, the prompt templates and the skills", async () => {
    const test = await client();
    await newSession(test, tempCwd());
    const update = await test.waitFor(isCommands);
    if (update.sessionUpdate !== "available_commands_update") throw new Error("not a commands update");
    // The CLI's built-in extensions and the user's skills come along too.
    expect(update.availableCommands[0]?.name).toBe("compact");
    expect(update.availableCommands).toEqual(
      expect.arrayContaining([
        { name: "ask", description: "Ask the user a few things", input: { hint: "optional arguments" } },
        { name: "boom", description: "Fails", input: { hint: "optional arguments" } },
        { name: "greet", description: "Greet someone", input: { hint: "optional arguments" } },
        { name: "skill:demo", description: "A demo skill", input: { hint: "optional arguments" } },
      ]),
    );
  });

  test("expands a prompt template", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    let sent = "";
    faux().setResponses([
      (context) => {
        sent = JSON.stringify(context.messages);
        return fauxAssistantMessage("Hello Ada!");
      },
    ]);
    expect(await prompt(test, sessionId, "/greet Ada")).toEqual({ stopReason: "end_turn" });
    expect(sent).toContain("Say hello to Ada.");
  });

  test("compacts the context with the given instructions", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    faux().setResponses([fauxAssistantMessage("First answer."), fauxAssistantMessage("Second answer.")]);
    await prompt(test, sessionId, "hi");
    await prompt(test, sessionId, "and again");
    let requests = "";
    const summarize = (context: { messages: unknown[] }) => {
      requests += JSON.stringify(context.messages);
      return fauxAssistantMessage("## Goal\nSay hi.");
    };
    // The history and the prefix of the turn it cuts are summarized apart.
    faux().setResponses([summarize, summarize]);
    expect(await prompt(test, sessionId, "/compact keep the greeting")).toEqual({ stopReason: "end_turn" });
    expect(requests).toContain("keep the greeting");
    expect(notices(test, sessionId)).toEqual([
      { text: expect.stringMatching(/^Context compacted \(\d+ tokens before\)\.$/), notice: { severity: "info" } },
    ]);
  });

  test("reports a failing extension command as an error notice", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    expect(await prompt(test, sessionId, "/boom")).toEqual({ stopReason: "end_turn" });
    expect(notices(test, sessionId)).toEqual([{ text: "/boom failed: kaboom", notice: { severity: "error" } }]);
  });
});

describe("extension dialogs", () => {
  test("asks choices as permissions and text as elicitations, then shows the notification and custom message", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    test.answerPermission = (request) => ({
      outcome: { outcome: "selected", optionId: request.options[0]?.optionId === "yes" ? "yes" : "choice-1" },
    });
    test.answerElicitation = (request) => ({
      action: "accept",
      content: { value: request.message === "Notes" ? "my notes" : "Ada" },
    });

    expect(await prompt(test, sessionId, "/ask")).toEqual({ stopReason: "end_turn" });

    expect(globalThis.__piAcpUi).toEqual({ color: "Blue", sure: true, name: "Ada", notes: "my notes" });
    const [select, confirm] = test.permissions;
    expect(select).toMatchObject({
      sessionId,
      toolCall: {
        toolCallId: expect.stringMatching(/^pi-ui-/),
        title: "Pick a color",
        kind: "other",
        status: "pending",
        rawInput: { method: "select", title: "Pick a color", options: ["Red", "Blue", "No thanks"] },
      },
      options: [
        { optionId: "choice-0", name: "Red", kind: "allow_once" },
        { optionId: "choice-1", name: "Blue", kind: "allow_once" },
        { optionId: "choice-2", name: "No thanks", kind: "reject_once" },
      ],
    });
    expect(confirm).toMatchObject({
      toolCall: {
        title: "Sure?",
        rawInput: { method: "confirm", title: "Sure?", message: "Really Blue?" },
        content: [{ type: "content", content: { type: "text", text: "Really Blue?" } }],
      },
      options: [
        { optionId: "yes", name: "Yes", kind: "allow_once" },
        { optionId: "no", name: "No", kind: "reject_once" },
      ],
    });
    expect(test.elicitations).toEqual([
      {
        mode: "form",
        sessionId,
        message: "Your name?",
        requestedSchema: {
          type: "object",
          properties: { value: { type: "string", description: "first name" } },
          required: ["value"],
        },
      },
      {
        mode: "form",
        sessionId,
        message: "Notes",
        requestedSchema: {
          type: "object",
          properties: { value: { type: "string", default: "draft notes" } },
          required: ["value"],
        },
      },
    ]);
    expect(notices(test, sessionId)).toEqual([
      { text: "Picked Blue", notice: { severity: "warning" } },
      { text: "Agent reviewer finished.", notice: { severity: "info", customType: "agent-done" } },
    ]);
  });

  test("dismisses text dialogs when the client does not answer elicitations", async () => {
    const test = await client({ elicitation: false });
    const { sessionId } = await newSession(test, tempCwd());
    test.answerPermission = (request) => ({
      outcome: { outcome: "selected", optionId: request.options[0]?.optionId === "yes" ? "no" : "choice-0" },
    });
    await prompt(test, sessionId, "/ask");
    expect(globalThis.__piAcpUi).toEqual({ color: "Red", sure: false, name: undefined, notes: undefined });
    expect(test.elicitations).toEqual([]);
  });

  test("dismisses an open dialog when the turn is cancelled", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    const never = new Promise<never>(() => {});
    test.answerPermission = () => never;
    const running = prompt(test, sessionId, "/ask");
    while (test.permissions.length === 0) await Bun.sleep(10);
    await test.connection.agent.notify("session/cancel", { sessionId });
    await running;
    expect(globalThis.__piAcpUi).toEqual({ color: undefined });
  });

  test("replays a shown custom message as a notice", async () => {
    const cwd = tempCwd();
    const first = await client();
    const { sessionId } = await newSession(first, cwd);
    faux().setResponses([fauxAssistantMessage("Hello.")]);
    await prompt(first, sessionId, "hi");
    first.answerPermission = () => ({ outcome: { outcome: "selected", optionId: "choice-0" } });
    await prompt(first, sessionId, "/ask");
    await first.connection.agent.request("session/close", { sessionId });

    const second = await client();
    await second.connection.agent.request("session/load", { sessionId, cwd, mcpServers: [] });
    expect(notices(second, sessionId)).toEqual([
      { text: "Agent reviewer finished.", notice: { severity: "info", customType: "agent-done" } },
    ]);
  });
});
