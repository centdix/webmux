import { expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { FIXTURES, PI_AGENT_DIR, chunkText, faux, newSession, prompt, tempCwd, useClients } from "./helpers";

const client = useClients();

test("a prompt sent while an extension's own run streams waits for it", async () => {
  const test = await client({ extensionPaths: [join(FIXTURES, "background-extension.ts")] });
  const { sessionId } = await newSession(test);
  faux().setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.5" }, { id: "bg-sleep" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("background done"),
    fauxAssistantMessage("hi reply"),
  ]);
  expect(await prompt(test, sessionId, "/bg")).toEqual({ stopReason: "end_turn" });
  await test.waitFor((update) => update.sessionUpdate === "tool_call" && update.toolCallId === "bg-sleep");

  expect(await prompt(test, sessionId, "hi")).toEqual({ stopReason: "end_turn" });
  const answers = test
    .updatesOf(sessionId, "agent_message_chunk")
    .map((update) => (update.content.type === "text" ? update.content.text : ""));
  expect(answers.join("")).toBe("background donehi reply");
});

test("a cancel during the prompt's preflight stops the run before its tools", async () => {
  const test = await client({ extensionPaths: [join(FIXTURES, "background-extension.ts")] });
  const cwd = tempCwd();
  const { sessionId } = await newSession(test, cwd);
  faux().setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "echo RAN > ran.txt" }, { id: "late" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("after the cancel"),
  ]);
  const running = prompt(test, sessionId, "slowinput go");
  await Bun.sleep(100);
  await test.connection.agent.notify("session/cancel", { sessionId });
  expect(await running).toEqual({ stopReason: "cancelled" });
  expect(existsSync(join(cwd, "ran.txt"))).toBe(false);
});

test("closing a session shuts it down as pi does, and ends its running prompt cancelled", async () => {
  const test = await client({ extensionPaths: [join(FIXTURES, "shutdown-extension.ts")] });
  const { sessionId } = await newSession(test);
  faux().setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" }, { id: "slow" })], { stopReason: "toolUse" }),
  ]);
  const running = prompt(test, sessionId, "sleep");
  const waiting = prompt(test, sessionId, "never runs");
  await test.waitFor((update) => update.sessionUpdate === "tool_call_update" && update.status === "in_progress");
  const before = globalThis.__piAcpShutdowns ?? 0;

  await test.connection.agent.request("session/close", { sessionId });

  expect(globalThis.__piAcpShutdowns).toBe(before + 1);
  expect(await running).toEqual({ stopReason: "cancelled" });
  expect(await waiting).toEqual({ stopReason: "cancelled" });
});

test("a user extension that fails to load is skipped, one of webmux's fails the session", async () => {
  const userExtensions = join(PI_AGENT_DIR, "extensions");
  mkdirSync(userExtensions, { recursive: true });
  await Bun.write(join(userExtensions, "broken.ts"), 'throw new Error("broken user extension");\n');
  try {
    const cwd = tempCwd();
    const test = await client();
    const { sessionId } = await newSession(test, cwd);
    const notice = await test.waitFor((update) => update.sessionUpdate === "agent_message_chunk");
    expect(chunkText([notice])).toStartWith(`pi could not load the extension ${join(userExtensions, "broken.ts")}:`);
    expect(test.updatesOf(sessionId, "agent_message_chunk")[0]?._meta).toEqual({
      webmux: { notice: { severity: "error" } },
    });

    // A client that resumes the session kept its chat, which already shows the notice.
    faux().setResponses([fauxAssistantMessage("Hello.")]);
    await prompt(test, sessionId, "hi");
    await test.connection.agent.request("session/close", { sessionId });
    const second = await client();
    await second.connection.agent.request("session/resume", { sessionId, cwd, mcpServers: [] });
    await second.waitFor((update) => update.sessionUpdate === "available_commands_update");
    faux().setResponses([fauxAssistantMessage("Still here.")]);
    await prompt(second, sessionId, "again");
    expect(chunkText(second.updatesOf(sessionId, "agent_message_chunk"))).toBe("Still here.");
  } finally {
    rmSync(userExtensions, { recursive: true });
  }

  const test = await client({ extensionPaths: [join(FIXTURES, "broken-extension.ts")] });
  await expect(newSession(test)).rejects.toThrow("broken-extension.ts");
});
