import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { CreateElicitationResponse, SessionUpdate } from "@agentclientprotocol/sdk";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { FIXTURES, type TestClient, chunkText, faux, newSession, prompt, tempCwd, useClients } from "./helpers";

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
  test("asks choices and text as elicitations and confirmations as permissions, then notifies", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    test.answerPermission = () => ({ outcome: { outcome: "selected", optionId: "yes" } });
    const answers: Record<string, CreateElicitationResponse> = {
      "Pick a color": { action: "accept", content: { value: "Blue" } },
      "Your name?": { action: "accept", content: { value: "Ada" } },
      // Left empty: the field is optional.
      Notes: { action: "accept", content: {} },
    };
    test.answerElicitation = (request) => answers[request.message] ?? { action: "cancel" };

    expect(await prompt(test, sessionId, "/ask")).toEqual({ stopReason: "end_turn" });

    expect(globalThis.__piAcpUi).toEqual({ color: "Blue", sure: true, name: "Ada", notes: "" });
    expect(test.permissions).toEqual([
      {
        sessionId,
        toolCall: {
          toolCallId: expect.stringMatching(/^pi-ui-/),
          title: "Sure?",
          kind: "other",
          status: "pending",
          rawInput: { method: "confirm", title: "Sure?", message: "Really Blue?" },
          content: [{ type: "content", content: { type: "text", text: "Really Blue?" } }],
        },
        options: [
          { optionId: "yes", name: "Yes", kind: "allow_once" },
          { optionId: "no", name: "No", kind: "reject_once" },
        ],
      },
    ]);
    const form = (message: string, value: object, required: boolean) => ({
      mode: "form",
      sessionId,
      message,
      requestedSchema: {
        type: "object",
        properties: { value },
        ...(required ? { required: ["value"] } : {}),
      },
    });
    expect(test.elicitations).toEqual([
      form(
        "Pick a color",
        {
          type: "string",
          oneOf: [
            { const: "Red", title: "Red" },
            { const: "Blue", title: "Blue" },
            { const: "No thanks", title: "No thanks" },
          ],
        },
        true,
      ),
      form("Your name?", { type: "string", description: "first name" }, false),
      form("Notes", { type: "string", default: "draft notes" }, false),
    ]);
    expect(notices(test, sessionId)).toEqual([
      { text: "Picked Blue", notice: { severity: "warning" } },
      { text: "Agent reviewer finished.", notice: { severity: "info", customType: "agent-done" } },
    ]);
  });

  test("a declined choice is no choice", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    test.answerElicitation = () => ({ action: "decline" });
    await prompt(test, sessionId, "/ask");
    expect(globalThis.__piAcpUi).toEqual({ color: undefined });
  });

  test("without elicitations, asks choices as permissions and warns about the text it cannot ask", async () => {
    const test = await client({ elicitation: false });
    const { sessionId } = await newSession(test, tempCwd());
    test.answerPermission = (request) => ({
      outcome: { outcome: "selected", optionId: request.options[0]?.optionId === "yes" ? "no" : "choice-2" },
    });
    await prompt(test, sessionId, "/ask");
    expect(globalThis.__piAcpUi).toEqual({ color: "No thanks", sure: false, name: undefined, notes: undefined });
    expect(test.elicitations).toEqual([]);
    expect(test.permissions[0]).toMatchObject({
      toolCall: {
        title: "Pick a color",
        rawInput: { method: "select", title: "Pick a color", options: ["Red", "Blue", "No thanks"] },
      },
      options: [
        { optionId: "choice-0", name: "Red", kind: "allow_once" },
        { optionId: "choice-1", name: "Blue", kind: "allow_once" },
        { optionId: "choice-2", name: "No thanks", kind: "reject_once" },
      ],
    });
    expect(notices(test, sessionId).slice(0, 2)).toEqual([
      {
        text: 'An extension asked "Your name?", which needs an answer this client cannot give.',
        notice: { severity: "warning" },
      },
      {
        text: 'An extension asked "Notes", which needs an answer this client cannot give.',
        notice: { severity: "warning" },
      },
    ]);
  });

  test("withdraws an open dialog when the turn is cancelled, and dismisses the ones the turn opens after", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    let withdrawn = false;
    test.answerElicitation = (_request, signal) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => {
          withdrawn = true;
          resolve({ action: "cancel" });
        }),
      );
    const running = prompt(test, sessionId, "/twice");
    while (test.elicitations.length === 0) await Bun.sleep(10);
    await test.connection.agent.notify("session/cancel", { sessionId });

    expect(await running).toEqual({ stopReason: "cancelled" });
    while (!withdrawn) await Bun.sleep(10);
    expect(globalThis.__piAcpUi).toEqual({ first: undefined, second: false });
    expect(test.permissions).toEqual([]);

    // The next turn asks again.
    test.answerElicitation = () => ({ action: "accept", content: { value: "B" } });
    test.answerPermission = () => ({ outcome: { outcome: "selected", optionId: "yes" } });
    expect(await prompt(test, sessionId, "/twice")).toEqual({ stopReason: "end_turn" });
    expect(globalThis.__piAcpUi).toEqual({ first: "B", second: true });
  });

  test("dismisses a dialog at its timeout", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    test.answerElicitation = () => new Promise(() => {});
    expect(await prompt(test, sessionId, "/timed")).toEqual({ stopReason: "end_turn" });
    expect(globalThis.__piAcpUi).toEqual({ picked: undefined });
  });

  test("closes a session whose extension asks a question as it shuts down", async () => {
    const test = await client();
    const { sessionId } = await newSession(test, tempCwd());
    test.answerPermission = () => new Promise(() => {});
    globalThis.__piAcpAskOnShutdown = true;
    try {
      await test.connection.agent.request("session/close", { sessionId });
    } finally {
      globalThis.__piAcpAskOnShutdown = false;
    }
    expect(globalThis.__piAcpUi).toEqual({ save: false });
  });

  test("replays a shown custom message as a notice", async () => {
    const cwd = tempCwd();
    const first = await client();
    const { sessionId } = await newSession(first, cwd);
    faux().setResponses([fauxAssistantMessage("Hello.")]);
    await prompt(first, sessionId, "hi");
    first.answerElicitation = () => ({ action: "accept", content: { value: "Red" } });
    await prompt(first, sessionId, "/ask");
    await first.connection.agent.request("session/close", { sessionId });

    const second = await client();
    await second.connection.agent.request("session/load", { sessionId, cwd, mcpServers: [] });
    expect(notices(second, sessionId)).toEqual([
      { text: "Agent reviewer finished.", notice: { severity: "info", customType: "agent-done" } },
    ]);
  });

  test("on load, shows the history before what the extensions say as they start", async () => {
    const cwd = tempCwd();
    const extensionPaths = [join(FIXTURES, "start-notice-extension.ts")];
    const first = await client({ extensionPaths });
    const { sessionId } = await newSession(first, cwd);
    faux().setResponses([fauxAssistantMessage("Hello.")]);
    await prompt(first, sessionId, "hi");
    await first.connection.agent.request("session/close", { sessionId });

    const second = await client({ extensionPaths });
    await second.connection.agent.request("session/load", { sessionId, cwd, mcpServers: [] });
    const shown = second.updatesOf(sessionId, "agent_message_chunk").map((update) => chunkText([update]));
    expect(shown).toEqual(["Hello.", "Extension ready"]);
  });
});
