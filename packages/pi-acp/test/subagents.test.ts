import { expect, test } from "bun:test";
import { join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  FIXTURES,
  type TestClient,
  childBash,
  childText,
  chunkText,
  faux,
  newSession,
  prompt,
  scriptedSubagent,
  tempCwd,
  useClients,
} from "./helpers";
import type { ScriptedSubagent } from "./fixtures/subagents-extension";

const client = useClients();

function meta(update: SessionUpdate): Record<string, unknown> {
  const webmux = update._meta?.webmux;
  return typeof webmux === "object" && webmux !== null ? { ...webmux } : {};
}

/** A session whose answer to "go" starts the given subagents in the background, then says "launched"; each
 *  subagent's end gets an answer. */
async function launch(
  subagents: { id: string; name: string }[] = [{ id: "launch-1", name: "explore" }],
): Promise<{ test: TestClient; sessionId: string }> {
  const test = await client({ extensionPaths: [join(FIXTURES, "subagents-extension.ts")] });
  const { sessionId } = await newSession(test, tempCwd());
  faux().setResponses([
    fauxAssistantMessage(
      subagents.map(({ id, name }) =>
        fauxToolCall("agent_start", { name, prompt: "look around", model: "haiku" }, { id }),
      ),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("launched"),
    ...subagents.map(() => fauxAssistantMessage("The subagent is done.")),
  ]);
  expect(await prompt(test, sessionId, "go")).toEqual({ stopReason: "end_turn" });
  return { test, sessionId };
}

/** The id of the session the launch announced as `title`. */
function childId(test: TestClient, sessionId: string, title: string): string {
  const announced = test.updatesOf(sessionId, "subagent_update").find((update) => update.title === title);
  if (!announced) throw new Error(`no subagent ${title} was announced`);
  return announced.sessionId;
}

/** The state each subagent of the session ended in, by the id of its session. */
function endStates(test: TestClient, sessionId: string): Record<string, unknown> {
  return Object.fromEntries(
    test.updatesOf(sessionId, "subagent_update").map((update) => [update.sessionId, update.state]),
  );
}

function play(child: ScriptedSubagent, events: { type: string }[]): void {
  for (const event of events) child.event(event);
}

/** The parent's own answers, which are neither the subagent's nor notices. */
function answers(test: TestClient, sessionId: string): string {
  return chunkText(test.updatesOf(sessionId, "agent_message_chunk").filter((update) => !meta(update).notice));
}

async function waitForAnswer(test: TestClient, sessionId: string, text: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (answers(test, sessionId) !== text) {
    if (Date.now() > deadline) throw new Error(`answered ${JSON.stringify(answers(test, sessionId))}`);
    await Bun.sleep(10);
  }
}

test("a background subagent: announced as a session of its own, which gets its steps, then its end", async () => {
  const { test, sessionId } = await launch();
  const id = childId(test, sessionId, "explore");
  expect(test.updatesOf(sessionId, "subagent_update")).toMatchObject([
    { sessionId: id, description: "haiku", state: { state: "running" } },
  ]);

  const child = scriptedSubagent("explore");
  const ls = childBash("call-1", "ls", "a.txt\n");
  play(child, ls.start);
  play(child, ls.end);
  play(child, childText("Found a.txt."));
  child.end("Found a.txt.");
  await waitForAnswer(test, sessionId, "launchedThe subagent is done.");

  expect(test.updatesOf(id, "tool_call")).toMatchObject([{ toolCallId: "call-1", name: "bash", title: "ls" }]);
  expect(test.updatesOf(id, "tool_call_update").at(-1)).toMatchObject({
    status: "completed",
    _meta: { terminal_output: { data: "a.txt\n" }, terminal_exit: { exit_code: 0 } },
  });
  expect(chunkText(test.updatesOf(id, "agent_message_chunk"))).toBe("Found a.txt.");
  expect(endStates(test, sessionId)).toEqual({ [id]: { state: "idle", stopReason: "end_turn" } });
  const notice = test.updatesOf(sessionId, "agent_message_chunk").find((update) => isNotice(update, "agent-done"));
  expect(chunkText(notice ? [notice] : [])).toContain('"explore" finished');
});

test("a stopped subagent ends cancelled, and its running step fails", async () => {
  const { test, sessionId } = await launch();
  const child = scriptedSubagent("explore");
  const sleep = childBash("call-1", "sleep 9", "");
  play(child, sleep.start);
  child.end("", "stopped");
  play(child, sleep.end);
  await waitForAnswer(test, sessionId, "launchedThe subagent is done.");

  const id = childId(test, sessionId, "explore");
  expect(test.updatesOf(id, "tool_call_update").map((update) => update.status)).toEqual(["in_progress", "failed"]);
  expect(endStates(test, sessionId)).toEqual({ [id]: { state: "idle", stopReason: "cancelled" } });
});

test("two subagents at once keep their steps apart, and one failing does not fail the other", async () => {
  const { test, sessionId } = await launch([
    { id: "L1", name: "one" },
    { id: "L2", name: "two" },
  ]);
  const one = scriptedSubagent("one");
  const two = scriptedSubagent("two");
  play(one, childBash("call-1", "ls", "x\n").start);
  play(two, childBash("call-1", "pwd", "/\n").start);
  one.end("died (exit 1)", "failed");
  two.end("all good");
  await waitForAnswer(test, sessionId, "launchedThe subagent is done.The subagent is done.");

  const [first, second] = [childId(test, sessionId, "one"), childId(test, sessionId, "two")];
  expect(test.updatesOf(first, "tool_call").map((update) => update.title)).toEqual(["ls"]);
  expect(test.updatesOf(second, "tool_call").map((update) => update.title)).toEqual(["pwd"]);
  expect(endStates(test, sessionId)).toMatchObject({
    [first]: { stopReason: "error", error: { message: "died (exit 1)" } },
    [second]: { stopReason: "end_turn" },
  });
});

test("a malformed child event is dropped, and the subagent goes on", async () => {
  const { test, sessionId } = await launch();
  const child = scriptedSubagent("explore");
  play(child, [
    { type: "message_start" },
    { type: "message_update" },
    { type: "tool_execution_start", toolCallId: "c", toolName: "edit", args: { path: 5 } },
  ] as { type: string }[]);
  play(child, childBash("call-1", "ls", "x\n").start);
  await test.waitFor((update) => update.sessionUpdate === "tool_call" && update.toolCallId === "call-1");
  expect(test.updatesOf(sessionId, "agent_message_chunk").filter((update) => meta(update).notice)).toEqual([]);
});

test("a subagent of a closed session sends nothing more", async () => {
  const { test, sessionId } = await launch();
  const child = scriptedSubagent("explore");
  const sleep = childBash("call-1", "sleep 9", "");
  play(child, sleep.start);
  await test.waitFor((update) => update.sessionUpdate === "tool_call" && update.toolCallId === "call-1");
  await test.connection.agent.request("session/close", { sessionId });
  const before = test.updates.length;
  play(child, sleep.end);
  child.end("late");
  await Bun.sleep(100);
  expect(test.updates.slice(before)).toEqual([]);
});

function isNotice(update: SessionUpdate, customType: string): boolean {
  const notice = meta(update).notice;
  return typeof notice === "object" && notice !== null && "customType" in notice && notice.customType === customType;
}
