import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { FIXTURES, PI_AGENT_DIR, type TestClient, connect, faux, tempCwd } from "./helpers";

let open: TestClient[] = [];

async function client(extensionPaths: readonly string[] = []): Promise<TestClient> {
  const created = await connect(extensionPaths);
  open.push(created);
  return created;
}

afterEach(() => {
  for (const entry of open) entry.close();
  open = [];
});

async function newSession(test: TestClient, cwd = tempCwd()): Promise<string> {
  return (await test.connection.agent.request("session/new", { cwd, mcpServers: [] })).sessionId;
}

function prompt(test: TestClient, sessionId: string, text: string): Promise<{ stopReason: string }> {
  return test.connection.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
}

test("a prompt sent while an extension's own run streams waits for it", async () => {
  const test = await client([join(FIXTURES, "background-extension.ts")]);
  const sessionId = await newSession(test);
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
  const test = await client([join(FIXTURES, "background-extension.ts")]);
  const cwd = tempCwd();
  const sessionId = await newSession(test, cwd);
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
  const test = await client([join(FIXTURES, "shutdown-extension.ts")]);
  const sessionId = await newSession(test);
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
    const test = await client();
    expect(await newSession(test)).toBeString();
  } finally {
    rmSync(userExtensions, { recursive: true });
  }

  const test = await client([join(FIXTURES, "broken-extension.ts")]);
  await expect(newSession(test)).rejects.toThrow("broken-extension.ts");
});
