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
const LAUNCH = "launch-1";

function meta(update: SessionUpdate): Record<string, unknown> {
  const webmux = update._meta?.webmux;
  return typeof webmux === "object" && webmux !== null ? { ...webmux } : {};
}

/** A session whose answer to "go" starts the given subagents in the background, then says "launched"; each
 *  subagent's end gets an answer. */
async function launch(
  subagents: { id: string; name: string; prompt?: string }[] = [{ id: LAUNCH, name: "explore" }],
): Promise<{ test: TestClient; sessionId: string }> {
  const test = await client({ extensionPaths: [join(FIXTURES, "subagents-extension.ts")] });
  const { sessionId } = await newSession(test, tempCwd());
  faux().setResponses([
    fauxAssistantMessage(
      subagents.map(({ id, name, prompt }) =>
        fauxToolCall("agent_start", { name, prompt: prompt ?? "look around", model: "haiku" }, { id }),
      ),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("launched"),
    ...subagents.map(() => fauxAssistantMessage("The subagent is done.")),
  ]);
  expect(await prompt(test, sessionId, "go")).toEqual({ stopReason: "end_turn" });
  return { test, sessionId };
}

/** The last update of the session's tool call `toolCallId` that carries `_meta.webmux.subagent`. */
function lastLaunchUpdate(test: TestClient, sessionId: string, toolCallId: string): SessionUpdate | undefined {
  return test
    .updatesOf(sessionId, "tool_call_update")
    .findLast((update) => update.toolCallId === toolCallId && meta(update).subagent);
}

function play(child: ScriptedSubagent, events: { type: string }[]): void {
  for (const event of events) child.event(event);
}

/** The parent's own answers, which are neither the subagent's nor notices. */
function answers(test: TestClient, sessionId: string): string {
  return chunkText(
    test
      .updatesOf(sessionId, "agent_message_chunk")
      .filter((update) => !meta(update).parentToolCallId && !meta(update).notice),
  );
}

async function waitForAnswer(test: TestClient, sessionId: string, text: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (answers(test, sessionId) !== text) {
    if (Date.now() > deadline) throw new Error(`answered ${JSON.stringify(answers(test, sessionId))}`);
    await Bun.sleep(10);
  }
}

function childUpdates(test: TestClient): SessionUpdate[] {
  return test.updates.map((notification) => notification.update).filter((update) => meta(update).parentToolCallId);
}

test("a background subagent: launch completed at once, its steps under the launch, then its report", async () => {
  const { test, sessionId } = await launch();
  const launchUpdates = test.updatesOf(sessionId, "tool_call_update").filter((update) => update.toolCallId === LAUNCH);
  expect(launchUpdates.find((update) => meta(update).subagent)).toMatchObject({
    title: "explore",
    _meta: { webmux: { subagent: { agentType: "haiku", inBackground: true, report: null } } },
  });
  expect(launchUpdates.at(-1)?.status).toBe("completed");

  const child = scriptedSubagent("explore");
  const ls = childBash("call-1", "ls", "a.txt\n");
  play(child, ls.start);
  await test.waitFor(
    (update) =>
      update.sessionUpdate === "tool_call_update" &&
      update.status === "in_progress" &&
      meta(update).parentToolCallId === LAUNCH,
  );
  play(child, ls.end);
  play(child, childText("Looking further."));
  play(child, childBash("call-2", "pwd", "/\n").start);
  play(child, childText("Found a.txt."));
  child.end("Found a.txt.");
  await waitForAnswer(test, sessionId, "launchedThe subagent is done.");

  const steps = childUpdates(test);
  expect(steps.every((update) => meta(update).parentToolCallId === LAUNCH)).toBe(true);
  expect(steps.find((update) => update.sessionUpdate === "tool_call")).toMatchObject({
    toolCallId: `${LAUNCH}/call-1`,
    name: "bash",
    title: "ls",
    _meta: { terminal_info: { terminal_id: `${LAUNCH}/call-1` } },
  });
  expect(
    steps.find((update) => update.sessionUpdate === "tool_call_update" && update.status === "completed"),
  ).toMatchObject({
    toolCallId: `${LAUNCH}/call-1`,
    _meta: { terminal_output: { data: "a.txt\n" }, terminal_exit: { exit_code: 0 } },
  });
  // The last answer is the report, which the end carries: it is not a step too.
  expect(chunkText(steps.filter((update) => update.sessionUpdate === "agent_message_chunk"))).toBe("Looking further.");
  expect(lastLaunchUpdate(test, sessionId, LAUNCH)).toMatchObject({
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "Found a.txt." } }],
    _meta: { webmux: { subagent: { agentType: "haiku", inBackground: false, report: "Found a.txt." } } },
  });
  const notice = test.updatesOf(sessionId, "agent_message_chunk").find((update) => isNotice(update, "agent-done"));
  expect(chunkText(notice ? [notice] : [])).toContain('"explore" finished');
});

test("a stopped subagent fails its launch without a report, and its running step fails", async () => {
  const { test, sessionId } = await launch();
  const child = scriptedSubagent("explore");
  const sleep = childBash("call-1", "sleep 9", "");
  play(child, sleep.start);
  child.end("", "stopped");
  play(child, sleep.end);
  await waitForAnswer(test, sessionId, "launchedThe subagent is done.");

  const steps = childUpdates(test).filter((update) => update.sessionUpdate === "tool_call_update");
  expect(steps.map((update) => update.sessionUpdate === "tool_call_update" && update.status)).toEqual([
    "in_progress",
    "failed",
  ]);
  // No content: the card must not fall back to the launch's own result ("Started a1 …").
  expect(lastLaunchUpdate(test, sessionId, LAUNCH)).toMatchObject({
    status: "failed",
    content: [],
    _meta: { webmux: { subagent: { agentType: "haiku", inBackground: false, report: null } } },
  });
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

  const starts = childUpdates(test).filter((update) => update.sessionUpdate === "tool_call");
  expect(
    starts.map((update) => update.sessionUpdate === "tool_call" && [update.toolCallId, meta(update).parentToolCallId]),
  ).toEqual([
    ["L1/call-1", "L1"],
    ["L2/call-1", "L2"],
  ]);
  expect(lastLaunchUpdate(test, sessionId, "L1")).toMatchObject({
    status: "failed",
    _meta: { webmux: { subagent: { report: "died (exit 1)" } } },
  });
  expect(lastLaunchUpdate(test, sessionId, "L2")).toMatchObject({
    status: "completed",
    _meta: { webmux: { subagent: { report: "all good" } } },
  });
});

test("a subagent that ends before its launch call does reports after the launch call ends", async () => {
  const { test, sessionId } = await launch([{ id: LAUNCH, name: "early", prompt: "fail at once" }]);
  await waitForAnswer(test, sessionId, "launchedThe subagent is done.");
  const launchUpdates = test.updatesOf(sessionId, "tool_call_update").filter((update) => update.toolCallId === LAUNCH);
  expect(launchUpdates.findLastIndex((update) => update.status === "completed")).toBeLessThan(
    launchUpdates.findLastIndex((update) => update.status === "failed"),
  );
  expect(launchUpdates.at(-1)).toMatchObject({
    status: "failed",
    _meta: { webmux: { subagent: { inBackground: false, report: "could not start" } } },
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
  await test.waitFor((update) => update.sessionUpdate === "tool_call" && update.toolCallId === `${LAUNCH}/call-1`);
  expect(test.updatesOf(sessionId, "agent_message_chunk").filter((update) => meta(update).notice)).toEqual([]);
});

test("a subagent of a closed session sends nothing more", async () => {
  const { test, sessionId } = await launch();
  const child = scriptedSubagent("explore");
  const sleep = childBash("call-1", "sleep 9", "");
  play(child, sleep.start);
  await test.waitFor((update) => update.sessionUpdate === "tool_call" && update.toolCallId === `${LAUNCH}/call-1`);
  await test.connection.agent.request("session/close", { sessionId });
  const before = test.updates.length;
  play(child, sleep.end);
  child.end("late");
  await Bun.sleep(100);
  expect(test.updates.slice(before).filter((notification) => notification.sessionId === sessionId)).toEqual([]);
});

function isNotice(update: SessionUpdate, customType: string): boolean {
  const notice = meta(update).notice;
  return typeof notice === "object" && notice !== null && "customType" in notice && notice.customType === customType;
}
