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

const client = useClients();
const LAUNCH = "launch-1";

function meta(update: SessionUpdate): Record<string, unknown> {
  const webmux = update._meta?.webmux;
  return typeof webmux === "object" && webmux !== null ? { ...webmux } : {};
}

/** A session whose answer to "go" starts the subagent `explore` in the background, then says "launched". */
async function launch(): Promise<{ test: TestClient; sessionId: string }> {
  const test = await client({ extensionPaths: [join(FIXTURES, "subagents-extension.ts")] });
  const { sessionId } = await newSession(test, tempCwd());
  faux().setResponses([
    fauxAssistantMessage(
      [fauxToolCall("agent_start", { name: "explore", prompt: "look around", model: "haiku" }, { id: LAUNCH })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("launched"),
    fauxAssistantMessage("The subagent is done."),
  ]);
  expect(await prompt(test, sessionId, "go")).toEqual({ stopReason: "end_turn" });
  return { test, sessionId };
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
  for (const event of ls.start) child.event(event);
  await test.waitFor(
    (update) =>
      update.sessionUpdate === "tool_call_update" &&
      update.status === "in_progress" &&
      meta(update).parentToolCallId === LAUNCH,
  );
  for (const event of ls.end) child.event(event);
  for (const event of childText("Found a.txt.")) child.event(event);
  await test.waitFor(
    (update) => update.sessionUpdate === "agent_message_chunk" && meta(update).parentToolCallId === LAUNCH,
  );

  const steps = childUpdates(test);
  expect(steps.every((update) => meta(update).parentToolCallId === LAUNCH)).toBe(true);
  expect(steps.find((update) => update.sessionUpdate === "tool_call")).toMatchObject({
    toolCallId: `${LAUNCH}/call-1`,
    name: "bash",
    title: "ls",
    _meta: { terminal_info: { terminal_id: `${LAUNCH}/call-1` } },
  });
  expect(steps.findLast((update) => update.sessionUpdate === "tool_call_update")).toMatchObject({
    toolCallId: `${LAUNCH}/call-1`,
    status: "completed",
    _meta: { terminal_output: { data: "a.txt\n" }, terminal_exit: { exit_code: 0 } },
  });
  expect(chunkText(steps.filter((update) => update.sessionUpdate === "agent_message_chunk"))).toBe("Found a.txt.");

  child.end("Found a.txt.");
  await waitForAnswer(test, sessionId, "launchedThe subagent is done.");
  const end = test
    .updatesOf(sessionId, "tool_call_update")
    .findLast((update) => update.toolCallId === LAUNCH && meta(update).subagent);
  expect(end?._meta).toEqual({
    webmux: { subagent: { agentType: "haiku", inBackground: false, report: "Found a.txt." } },
  });
  const notice = test.updatesOf(sessionId, "agent_message_chunk").find((update) => isNotice(update, "agent-done"));
  expect(chunkText(notice ? [notice] : [])).toContain('"explore" finished');
  // The parent's own answers are not the subagent's.
});

test("a subagent's step left running when it ends fails, and what it sends after is dropped", async () => {
  const { test, sessionId } = await launch();
  const child = scriptedSubagent("explore");
  const sleep = childBash("call-1", "sleep 9", "");
  for (const event of sleep.start) child.event(event);
  child.end("");
  for (const event of sleep.end) child.event(event);
  await waitForAnswer(test, sessionId, "launchedThe subagent is done.");

  const steps = childUpdates(test).filter((update) => update.sessionUpdate === "tool_call_update");
  expect(steps.map((update) => update.sessionUpdate === "tool_call_update" && update.status)).toEqual([
    "in_progress",
    "failed",
  ]);
  const end = test.updates.map(({ update }) => update).findLast((update) => meta(update).subagent);
  expect(meta(end ?? { sessionUpdate: "plan", entries: [] }).subagent).toEqual({
    agentType: "haiku",
    inBackground: false,
    report: null,
  });
});

function isNotice(update: SessionUpdate, customType: string): boolean {
  const notice = meta(update).notice;
  return typeof notice === "object" && notice !== null && "customType" in notice && notice.customType === customType;
}
