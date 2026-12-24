import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { AgentChatItem } from "@webmux/api-contract";
import { AcpChatProjection, convertElicitationFields, printedPrUrls } from "../services/acp-chat-projection";
import { isRecord } from "../lib/type-guards";

interface FixtureMessage {
  /** Milliseconds since the recording started. */
  t: number;
  dir: "client->agent" | "agent->client";
  msg: Record<string, unknown>;
}

async function readFixture(name: string): Promise<FixtureMessage[]> {
  const text = await Bun.file(join(import.meta.dir, "fixtures", "acp", `${name}.jsonl`)).text();
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line): FixtureMessage => {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed) || !isRecord(parsed.msg)) throw new Error(`bad fixture line in ${name}`);
      return {
        t: typeof parsed.t === "number" ? parsed.t : 0,
        dir: parsed.dir === "client->agent" ? "client->agent" : "agent->client",
        msg: parsed.msg,
      };
    });
}

/** Drives a projection through a recorded stream the way the session service does. The fixtures
 *  are the adapters' real output, so the casts below only re-type recorded JSON. */
async function project(
  name: string,
  options: { stopAfterLoad?: boolean; stopBeforeLoad?: boolean; onlyLoad?: boolean; untilMs?: number } = {},
): Promise<AcpChatProjection> {
  const projection = new AcpChatProjection("epoch");
  const pendingRequests = new Map<unknown, { kind: "permission" | "elicitation"; requestId: string }>();
  const loadIds = new Set<unknown>();
  let turns = 0;
  let skipping = options.onlyLoad === true;
  for (const { t, dir, msg } of await readFixture(name)) {
    if (options.untilMs !== undefined && t > options.untilMs) return projection;
    const params = isRecord(msg.params) ? msg.params : {};
    if (msg.method === "session/load") {
      if (options.stopBeforeLoad) return projection;
      skipping = false;
    }
    if (skipping) continue;
    if (dir === "client->agent") {
      if (msg.method === "session/load") {
        loadIds.add(msg.id);
        projection.startReplay();
      } else if (msg.method === "session/prompt" && Array.isArray(params.prompt)) {
        turns += 1;
        const text = params.prompt
          .map((block: unknown) => (isRecord(block) && typeof block.text === "string" ? block.text : ""))
          .join("");
        projection.beginTurn(`turn-${turns}`, text);
      } else if (!msg.method && pendingRequests.has(msg.id) && isRecord(msg.result)) {
        const pending = pendingRequests.get(msg.id);
        pendingRequests.delete(msg.id);
        const result = msg.result;
        if (pending?.kind === "permission" && isRecord(result.outcome)) {
          const optionId = typeof result.outcome.optionId === "string" ? result.outcome.optionId : null;
          projection.settlePermission(pending.requestId, optionId);
        } else if (pending?.kind === "elicitation" && result.action === "accept" && isRecord(result.content)) {
          const content: Record<string, string> = {};
          for (const [key, value] of Object.entries(result.content))
            if (typeof value === "string") content[key] = value;
          projection.settleElicitation(pending.requestId, { action: "accept", content });
        }
      }
      continue;
    }
    if (msg.method === "session/update" && isRecord(params.update)) {
      projection.applyUpdate(String(params.sessionId), params.update as SessionUpdate);
    } else if (msg.method === "session/request_permission") {
      const requestId = `perm-${pendingRequests.size}-${String(msg.id)}`;
      pendingRequests.set(msg.id, { kind: "permission", requestId });
      projection.addPermission(requestId, params as Parameters<AcpChatProjection["addPermission"]>[1]);
    } else if (msg.method === "elicitation/create") {
      const requestId = `elicit-${String(msg.id)}`;
      pendingRequests.set(msg.id, { kind: "elicitation", requestId });
      projection.addElicitation(requestId, {
        message: typeof params.message === "string" ? params.message : "",
        toolCallId: typeof params.toolCallId === "string" ? params.toolCallId : null,
        requestedSchema: params.requestedSchema,
      });
    } else if (!msg.method && isRecord(msg.result)) {
      if (loadIds.has(msg.id)) projection.endReplay();
      else if (typeof msg.result.stopReason === "string") projection.endTurn();
      if (Array.isArray(msg.result.configOptions)) {
        projection.setConfigOptions(msg.result.configOptions as Parameters<AcpChatProjection["setConfigOptions"]>[0]);
      }
      if (loadIds.has(msg.id) && options.stopAfterLoad) return projection;
    }
  }
  return projection;
}

function items(projection: AcpChatProjection): AgentChatItem[] {
  return projection.page(null, 10_000).items;
}

function toolCalls(projection: AcpChatProjection): Extract<AgentChatItem, { type: "tool_call" }>[] {
  return items(projection).filter((item) => item.type === "tool_call");
}

describe("AcpChatProjection on recorded adapter streams", () => {
  it("keeps the latest Claude diff and groups message chunks by messageId", async () => {
    const projection = await project("claude-tool-call-diff");
    const edit = toolCalls(projection).find((call) => call.name === "Edit");
    expect(edit?.status).toBe("completed");
    expect(edit?.kind).toBe("edit");
    expect(edit?.title).toBe("Edit math.ts");
    const diff = edit?.content.find((block) => block.type === "diff");
    // The first update carried only the old_string snippet; the last one is the full file.
    expect(diff?.type === "diff" && diff.oldText?.startsWith("export function add")).toBe(true);
    expect(diff?.type === "diff" && diff.newText.includes("export function sub")).toBe(true);

    const bash = toolCalls(projection).find((call) => call.name === "Bash");
    expect(bash?.title).toBe("cat -A math.ts | head -50");
    expect(bash?.content.some((block) => block.type === "text" && block.text.includes("export function add"))).toBe(
      true,
    );

    const messages = items(projection).filter((item) => item.type === "agent_message");
    expect(messages.map((message) => message.type === "agent_message" && message.text)).toEqual(["DONE"]);
    expect(items(projection)[0]).toMatchObject({ type: "user_message", turnId: "turn-1" });
  });

  it("reads Codex shell output from the terminal _meta deltas and its exit code", async () => {
    const projection = await project("codex-tool-call-diff");
    const [first, editCall, last] = toolCalls(projection);
    expect(first?.kind).toBe("execute");
    expect(first?.status).toBe("completed");
    const terminal = first?.content[0];
    expect(terminal?.type).toBe("terminal");
    expect(terminal?.type === "terminal" && terminal.output).toContain("export function add");
    expect(terminal?.type === "terminal" && terminal.exitCode).toBe(0);
    expect(editCall?.content[0]?.type).toBe("diff");
    expect(last?.content[0]?.type === "terminal" && last.content[0].output).toContain("diff --git a/math.ts");
  });

  it("shows pi's thinking, its edit as a diff, its shell output from the terminal _meta, and its config options", async () => {
    const projection = await project("pi-tool-call");
    expect(items(projection).map((item) => item.type)).toEqual([
      "user_message",
      "thought",
      "agent_message",
      "tool_call",
      "tool_call",
      "agent_message",
    ]);
    expect(items(projection)[1]).toMatchObject({ type: "thought", text: expect.stringContaining("sub function") });
    const [edit, bash] = toolCalls(projection);
    expect(edit).toMatchObject({ title: "edit", kind: "edit", status: "completed" });
    expect(edit?.locations).toEqual([{ path: "/tmp/acp-fixture/wt/math.ts", line: 1 }]);
    const diff = edit?.content[0];
    expect(diff?.type === "diff" && diff.path).toBe("/tmp/acp-fixture/wt/math.ts");
    expect(diff?.type === "diff" && diff.newText).toContain("export function sub");

    expect(bash).toMatchObject({ title: "cat math.ts", kind: "execute", status: "completed" });
    const terminal = bash?.content[0];
    expect(terminal?.type === "terminal" && terminal.output).toContain("export function sub");
    expect(terminal?.type === "terminal" && terminal.exitCode).toBe(0);

    expect(items(projection).at(-1)).toMatchObject({ type: "agent_message", text: "DONE" });
    expect(projection.configOptions.map((option) => option.id)).toEqual(["model", "thought_level"]);
    const thinking = projection.configOptions.find((option) => option.id === "thought_level");
    expect(thinking?.type === "select" && thinking.options.map((option) => option.name)).toContain("medium");
    expect(projection.commands.map((command) => command.name)).toContain("compact");
  });

  it("rebuilds a pi replay with its edit diff and its shell output", async () => {
    const projection = await project("pi-load", { stopAfterLoad: true });
    expect(items(projection).map((item) => [item.type, item.turnId])).toEqual([
      ["user_message", "replay:1"],
      ["thought", "replay:1"],
      ["agent_message", "replay:1"],
      ["tool_call", "replay:1"],
      ["tool_call", "replay:1"],
      ["agent_message", "replay:1"],
    ]);
    const [edit, bash] = toolCalls(projection);
    expect(edit).toMatchObject({ kind: "edit", status: "completed" });
    const diff = edit?.content[0];
    expect(diff?.type === "diff" && diff.path).toBe("/tmp/acp-fixture/wt/math.ts");
    expect(diff?.type === "diff" && diff.newText).toContain("export function sub");
    expect(bash).toMatchObject({ title: "cat math.ts", status: "completed" });
    const terminal = bash?.content[0];
    expect(terminal?.type === "terminal" && terminal.output).toContain("export function sub");
  });

  it("accepts updates that arrive after the turn ended", async () => {
    const projection = await project("codex-cancel-running-tool");
    const [call] = toolCalls(projection).slice(-1);
    expect(call?.status).toBe("failed");
    const terminal = call?.content[0];
    expect(terminal?.type === "terminal" && terminal.output).toContain("Read-only file system");
    expect(terminal?.type === "terminal" && terminal.exitCode).toBe(1);
  });

  it("rebuilds a Claude replay as turns and marks the call left pending as interrupted", async () => {
    const projection = await project("claude-kill-mid-permission-load", { stopAfterLoad: true });
    expect(items(projection).map((item) => [item.type, item.turnId])).toEqual([
      ["user_message", "replay:1"],
      ["agent_message", "replay:1"],
      ["user_message", "replay:2"],
      ["tool_call", "replay:2"],
    ]);
    expect(projection.configOptions.find((option) => option.id === "mode")?.currentValue).toBe("default");
    expect(projection.currentTurnId).toBeNull();
    expect(toolCalls(projection)[0]?.status).toBe("interrupted");

    projection.markInterrupted();
    expect(items(projection).at(-1)).toMatchObject({ type: "turn_interrupted", turnId: "replay:2" });
  });

  it("rebuilds a Codex replay, which drops the cut call, so only the marker shows the interruption", async () => {
    const projection = await project("codex-kill-mid-permission-load", { stopAfterLoad: true });
    expect(
      items(projection)
        .filter((item) => item.type !== "thought")
        .map((item) => item.type),
    ).toEqual(["user_message", "agent_message", "user_message", "agent_message"]);
    expect(toolCalls(projection)).toEqual([]);
    expect(projection.commands.length).toBeGreaterThan(0);
  });

  it("turns Claude's AskUserQuestion into an elicitation with its options and answer", async () => {
    const projection = await project("claude-ask-user-question");
    const question = items(projection).find((item) => item.type === "elicitation");
    expect(question?.type === "elicitation" && question.fields).toEqual([
      {
        key: "question_0",
        kind: "string",
        title: "Colour",
        description: null,
        required: false,
        options: [
          { value: "Red", title: "Red", description: "Red is your favourite colour." },
          { value: "Blue", title: "Blue", description: "Blue is your favourite colour." },
        ],
      },
      {
        key: "question_0_custom",
        kind: "string",
        title: "Other",
        description: "Type your own answer, or add a note to the option you chose above (optional).",
        required: false,
        options: [],
      },
    ]);
    expect(question).toMatchObject({ status: "accepted", answer: { question_0: "Blue" } });
    expect(projection.pendingRequests()).toEqual([]);
  });

  it("turns Codex's request_user_input into an elicitation with a required field", async () => {
    const projection = await project("codex-request-user-input");
    const question = items(projection).find((item) => item.type === "elicitation");
    expect(question?.type === "elicitation" && question.fields.map((field) => [field.key, field.required])).toEqual([
      ["favourite_colour", true],
      ["favourite_colour_note", false],
    ]);
  });

  it("shows ExitPlanMode as a switch_mode permission carrying the plan", async () => {
    const projection = await project("claude-exit-plan-mode");
    const [plan, edit] = items(projection).filter((item) => item.type === "permission_request");
    expect(plan).toMatchObject({ toolKind: "switch_mode", title: "Approve Plan", status: "selected" });
    expect(plan?.type === "permission_request" && plan.plan).toContain("# Add `mul(a, b)` to math.ts");
    expect(plan?.type === "permission_request" && plan.options.map((option) => option.kind)).toEqual([
      "allow_once",
      "allow_always",
      "allow_always",
      "reject_once",
    ]);
    expect(edit?.type === "permission_request" && edit.content[0]?.type).toBe("diff");
  });
});

describe("AcpChatProjection on recorded opencode streams", () => {
  it("builds the diff of an opencode write from its rawInput, and keeps the diff its edit sends", async () => {
    const projection = await project("opencode-tool-call-diff");
    const calls = toolCalls(projection);
    expect(calls.every((call) => call.status === "completed")).toBe(true);
    const write = calls.find((call) => call.title === "notes.txt");
    expect(write?.kind).toBe("edit");
    expect(write?.content).toEqual([
      { type: "diff", path: "/workspace/repo/notes.txt", oldText: null, newText: "hello" },
      { type: "text", text: "Wrote file successfully." },
    ]);
    const edit = calls.find((call) => call.title === "math.ts" && call.kind === "edit");
    const diffs = edit?.content.filter((block) => block.type === "diff") ?? [];
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.type === "diff" && diffs[0].newText).toContain("export function sub");

    const bash = calls.filter((call) => call.kind === "execute").at(-1);
    expect(bash?.title).toBe("cat math.ts");
    expect(bash?.content.some((block) => block.type === "text" && block.text.includes("export function sub"))).toBe(
      true,
    );
    expect(items(projection).filter((item) => item.type === "agent_message")).toMatchObject([{ text: "DONE" }]);
  });

  it("shows the diff of an opencode edit while it runs, before the edit sends its own", () => {
    const projection = new AcpChatProjection("epoch");
    projection.beginTurn("turn-1", "edit");
    const rawInput = { filePath: "/repo/a.ts", oldString: "a", newString: "b" };
    projection.applyUpdate("root", {
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "edit",
      kind: "edit",
      status: "in_progress",
      rawInput,
    });
    expect(toolCalls(projection)[0]?.content).toEqual([
      { type: "diff", path: "/repo/a.ts", oldText: "a", newText: "b" },
    ]);
  });

  it("settles opencode permissions: an allowed bash runs, a rejected write fails", async () => {
    const projection = await project("opencode-permission");
    const permissions = items(projection).filter((item) => item.type === "permission_request");
    expect(permissions.map((item) => item.type === "permission_request" && [item.toolKind, item.status])).toEqual([
      ["execute", "selected"],
      ["edit", "selected"],
    ]);
    expect(permissions[1]?.type === "permission_request" && permissions[1].content[0]?.type).toBe("diff");
    expect(projection.pendingRequests()).toEqual([]);
    expect(toolCalls(projection).map((call) => call.status)).toEqual(["completed", "failed"]);
  });

  it("completes an opencode bash call cut by a cancel with the abort in its output", async () => {
    const projection = await project("opencode-cancel-running-tool");
    const [call] = toolCalls(projection);
    expect(call?.status).toBe("completed");
    expect(call?.content.some((block) => block.type === "text" && block.text.includes("User aborted"))).toBe(true);
  });

  it("rebuilds an opencode replay with its tool calls and config options", async () => {
    const projection = await project("opencode-load", { stopAfterLoad: true });
    const types = items(projection).map((item) => item.type);
    expect(types[0]).toBe("user_message");
    expect(types.at(-1)).toBe("agent_message");
    const write = toolCalls(projection).find((call) => call.title === "notes.txt");
    expect(write?.content[0]).toEqual({
      type: "diff",
      path: "/workspace/repo/notes.txt",
      oldText: null,
      newText: "hello",
    });
    expect(projection.configOptions.map((option) => option.id)).toEqual(["model", "mode"]);
  });
});

describe("AcpChatProjection paging and pending requests", () => {
  it("pages from the newest item backwards", () => {
    const projection = new AcpChatProjection("epoch");
    for (let turn = 0; turn < 5; turn += 1) projection.beginTurn(`t${turn}`, `message ${turn}`);
    expect(projection.page(null, 2)).toMatchObject({ hasMore: true, items: [{ seq: 3 }, { seq: 4 }] });
    expect(projection.page(3, 2)).toMatchObject({ hasMore: true, items: [{ seq: 1 }, { seq: 2 }] });
    expect(projection.page(1, 2)).toMatchObject({ hasMore: false, items: [{ seq: 0 }] });
  });

  it("lists a permission as pending until it is settled", () => {
    const projection = new AcpChatProjection("epoch");
    projection.beginTurn("t", "go");
    projection.addPermission("p1", {
      sessionId: "s",
      toolCall: { toolCallId: "c1", title: "touch a", kind: "execute" },
      options: [{ optionId: "allow", name: "Yes", kind: "allow_once" }],
    });
    expect(projection.pendingRequests().map((item) => item.id)).toEqual(["p1"]);
    projection.settlePermission("p1", null);
    expect(projection.pendingRequests()).toEqual([]);
    expect(projection.get("p1")).toMatchObject({ status: "cancelled", selectedOptionId: null });
  });

  it("replays Claude's interruption marker as a notice, dropping the synthetic reply that follows it", () => {
    const projection = new AcpChatProjection("epoch");
    projection.startReplay();
    const text = (value: string) => ({ type: "text" as const, text: value });
    projection.applyUpdate("root", { sessionUpdate: "user_message_chunk", content: text("run it"), messageId: "u1" });
    projection.applyUpdate("root", { sessionUpdate: "agent_message_chunk", content: text("Running"), messageId: "a1" });
    projection.applyUpdate("root", {
      sessionUpdate: "user_message_chunk",
      content: text("[Request interrupted by user for tool use]"),
      messageId: "u2",
    });
    projection.applyUpdate("root", {
      sessionUpdate: "agent_message_chunk",
      content: text("No response requested."),
      messageId: "a2",
    });
    projection.applyUpdate("root", { sessionUpdate: "user_message_chunk", content: text("go on"), messageId: "u3" });
    projection.endReplay();

    expect(projection.page(null, 10).items.map((item) => [item.type, "text" in item ? item.text : null])).toEqual([
      ["user_message", "run it"],
      ["agent_message", "Running"],
      ["notice", "Interrupted"],
      ["user_message", "go on"],
    ]);
  });

  it("shows a message marked _meta.webmux.notice as a notice, between the assistant's words", () => {
    const projection = new AcpChatProjection("epoch");
    projection.beginTurn("t", "/ask");
    const text = (value: string) => ({ type: "text" as const, text: value });
    projection.applyUpdate("root", { sessionUpdate: "agent_message_chunk", content: text("Asking."), messageId: "a1" });
    projection.applyUpdate("root", {
      sessionUpdate: "agent_message_chunk",
      content: text("Agent reviewer finished."),
      messageId: "n1",
      _meta: { webmux: { notice: { severity: "info", customType: "agent-done" } } },
    });
    projection.applyUpdate("root", {
      sessionUpdate: "agent_message_chunk",
      content: text("Picked Blue"),
      messageId: "n2",
      _meta: { webmux: { notice: { severity: "warning" } } },
    });
    projection.applyUpdate("root", { sessionUpdate: "agent_message_chunk", content: text(" Done."), messageId: "a1" });

    expect(projection.page(null, 10).items.map((item) => [item.type, "text" in item ? item.text : null])).toEqual([
      ["user_message", "/ask"],
      ["agent_message", "Asking. Done."],
      ["notice", "Agent reviewer finished."],
      ["notice", "Picked Blue"],
    ]);
    expect(projection.page(null, 10).items[2]).toMatchObject({ severity: "info", turnId: "t" });
    expect(projection.page(null, 10).items[3]).toMatchObject({ severity: "warning" });
  });

  it("starts a generic block for an update about an unknown tool call", () => {
    const projection = new AcpChatProjection("epoch");
    projection.applyUpdate("root", {
      sessionUpdate: "tool_call_update",
      toolCallId: "x",
      rawInput: { a: 1 },
      rawOutput: "out",
    });
    expect(projection.get("tool:x")).toMatchObject({
      type: "tool_call",
      kind: "other",
      title: "Tool call",
      rawInput: { a: 1 },
      rawOutput: "out",
      turnId: null,
    });
  });
});

describe("AcpChatProjection usage", () => {
  it("keeps the last usage the adapter reported, with its cost in USD", () => {
    const projection = new AcpChatProjection("epoch");
    expect(projection.usage).toBeNull();
    const changes = projection.applyUpdate("root", {
      sessionUpdate: "usage_update",
      used: 1200,
      size: 200_000,
      cost: { amount: 0.42, currency: "USD" },
    });
    expect(changes).toEqual([{ type: "session" }]);
    expect(projection.usage).toEqual({ used: 1200, size: 200_000, costUsd: 0.42 });
  });

  it("keeps the last cost through updates that report none", () => {
    const projection = new AcpChatProjection("epoch");
    projection.applyUpdate("root", { sessionUpdate: "usage_update", used: 10, size: 100 });
    expect(projection.usage).toEqual({ used: 10, size: 100, costUsd: null });
    projection.applyUpdate("root", {
      sessionUpdate: "usage_update",
      used: 20,
      size: 100,
      cost: { amount: 1, currency: "USD" },
    });
    projection.applyUpdate("root", { sessionUpdate: "usage_update", used: 30, size: 100 });
    expect(projection.usage).toEqual({ used: 30, size: 100, costUsd: 1 });
  });

  it("has no cost for a zero amount or another currency", () => {
    const projection = new AcpChatProjection("epoch");
    projection.applyUpdate("root", {
      sessionUpdate: "usage_update",
      used: 10,
      size: 100,
      cost: { amount: 0, currency: "USD" },
    });
    projection.applyUpdate("root", {
      sessionUpdate: "usage_update",
      used: 20,
      size: 100,
      cost: { amount: 1, currency: "EUR" },
    });
    expect(projection.usage).toEqual({ used: 20, size: 100, costUsd: null });
  });

  it("reads the usage each recorded adapter reports", async () => {
    expect((await project("claude-tool-call-diff")).usage).toEqual({
      used: 29736,
      size: 1_000_000,
      costUsd: 0.7036758,
    });
    expect((await project("pi-tool-call")).usage).toEqual({ used: 1798, size: 100_000, costUsd: 0.006 });
    expect((await project("codex-tool-call-diff")).usage).toEqual({ used: 17109, size: 258_400, costUsd: null });
    expect((await project("opencode-tool-call-diff")).usage).toEqual({ used: 12216, size: 200_000, costUsd: null });
  });
});

describe("convertElicitationFields", () => {
  it("reads multi-select and scalar fields", () => {
    expect(
      convertElicitationFields({
        type: "object",
        properties: {
          tags: { type: "array", items: { anyOf: [{ const: "a", title: "A" }] } },
          count: { type: "integer", title: "Count" },
        },
        required: ["count"],
      }),
    ).toEqual([
      {
        key: "tags",
        kind: "multi_select",
        title: null,
        description: null,
        required: false,
        options: [{ value: "a", title: "A", description: null }],
      },
      { key: "count", kind: "integer", title: "Count", description: null, required: true, options: [] },
    ]);
  });
});

describe("printedPrUrls", () => {
  function shellCall(command: string, output: string, status: "completed" | "failed" = "completed"): AgentChatItem {
    return {
      id: "tool:1",
      seq: 0,
      turnId: "t",
      type: "tool_call",
      toolCallId: "1",
      name: "Bash",
      title: command,
      kind: "execute",
      status,
      content: [{ type: "text", text: output }],
      locations: [],
      rawInput: { command },
      rawOutput: undefined,
    };
  }

  it("finds every PR url once, whatever the command and even if it failed", () => {
    const output =
      "a https://github.com/o/r/pull/12\nb https://github.com/o/r.js/pull/3 https://github.com/o/r/pull/12";
    const urls = ["https://github.com/o/r/pull/12", "https://github.com/o/r.js/pull/3"];
    expect(printedPrUrls(shellCall("gh stack submit --auto", output))).toEqual(urls);
    expect(printedPrUrls(shellCall("gh pr create && false", output, "failed"))).toEqual(urls);
  });

  it("ignores calls without one, and tools other than the shell", () => {
    expect(printedPrUrls(shellCall("gh pr create", "https://github.com/o/r/issues/1"))).toEqual([]);
    const read = { ...shellCall("Read", "https://github.com/o/r/pull/12"), kind: "read" } as AgentChatItem;
    expect(printedPrUrls(read)).toEqual([]);
  });
});

describe("AcpChatProjection subagents", () => {
  /** An agent's items, each as its text or as the title and status of its step. */
  function outline(entries: AgentChatItem[]): string[] {
    return entries.map((item) => {
      if (item.type === "agent_message") return item.text;
      return item.type === "tool_call" || item.type === "subagent" ? `${item.title}: ${item.status}` : item.type;
    });
  }

  function subagents(entries: AgentChatItem[]): Extract<AgentChatItem, { type: "subagent" }>[] {
    return entries.filter((item) => item.type === "subagent");
  }

  function subagentItems(projection: AcpChatProjection, subagentId: string | undefined): AgentChatItem[] {
    return projection.subagentPage(subagentId ?? "", 200).items;
  }

  it("shows a Claude subagent and the one it launched, live and after a reload", async () => {
    for (const only of [{ stopBeforeLoad: true }, { onlyLoad: true }]) {
      const projection = await project("claude-nested-subagent", only);
      expect(items(projection).map((item) => item.type)).toEqual(["user_message", "subagent", "agent_message"]);
      const [outer] = subagents(items(projection));
      expect(outer).toMatchObject({
        title: "Outer",
        description: "general-purpose",
        status: "completed",
        steps: 1,
        report: expect.stringContaining("The nested launch worked"),
      });

      // The report is its last message.
      expect(outline(subagentItems(projection, outer?.subagentId))).toEqual(["Inner: completed", outer?.report ?? ""]);
      const [inner] = subagents(subagentItems(projection, outer?.subagentId));
      expect(outline(subagentItems(projection, inner?.subagentId))).toEqual([
        'ls; echo "exit=$?"; pwd: completed',
        inner?.report ?? "",
      ]);
    }
  });

  it("shows a Codex subagent working on after the turn that launched it, then its last message as its report", async () => {
    // 15 s in: the turn ended at 8 s, the subagent runs `sleep 6`.
    const running = await project("codex-background-subagent", { untilMs: 15_000 });
    expect(running.currentTurnId).toBeNull();
    expect(running.hasRunningWork).toBe(true);
    expect(subagents(items(running))).toMatchObject([
      { title: "List files", status: "in_progress", steps: 2, currentStep: "sleep 6", report: null },
    ]);

    for (const only of [{ stopBeforeLoad: true }, { onlyLoad: true }]) {
      const projection = await project("codex-background-subagent", only);
      expect(projection.hasRunningWork).toBe(false);
      const [subagent] = subagents(items(projection));
      expect(subagent).toMatchObject({ status: "completed", steps: 2, currentStep: null });
      expect(outline(subagentItems(projection, subagent?.subagentId))).toEqual([
        "I’ll list the workspace entries and wait six seconds before reporting them.",
        "List files: completed",
        "sleep 6: completed",
        "The workspace contains one visible file, `a.txt`.",
      ]);
      expect(subagent?.report).toBe("The workspace contains one visible file, `a.txt`.");
    }
  });

  it("interrupts a subagent killed with the adapter, and the call it was cut in", async () => {
    const projection = await project("claude-kill-mid-subagent-load", { onlyLoad: true });
    const [subagent] = subagents(items(projection));
    expect(subagent?.status).toBe("interrupted");
    expect(outline(subagentItems(projection, subagent?.subagentId))).toEqual([
      "ls: completed",
      "sleep 30: interrupted",
    ]);
  });

  it("shows a pi subagent next to the call that launched it, until it reports", async () => {
    // 3 s in: the subagent runs `sleep 8`.
    const running = await project("pi-background-subagent", { untilMs: 3_000 });
    expect(subagents(items(running))).toMatchObject([
      { title: "explore", description: "haiku", status: "in_progress", currentStep: "sleep 8" },
    ]);

    const projection = await project("pi-background-subagent");
    expect(items(projection).map((item) => item.type)).toEqual([
      "user_message",
      "tool_call",
      "subagent",
      "agent_message",
      "notice",
      "agent_message",
    ]);
    expect(subagents(items(projection))).toMatchObject([{ status: "completed", report: "Found one file, a.txt." }]);
  });

  const SUBAGENT = "sub-1";

  function launched(): AcpChatProjection {
    const projection = new AcpChatProjection("epoch");
    projection.beginTurn("t1", "go");
    projection.applyUpdate("root", {
      sessionUpdate: "subagent_update",
      sessionId: SUBAGENT,
      title: "Explore",
      state: { state: "running" },
    });
    return projection;
  }

  it("sends each step as a subagent change, and the subagent itself only when its summary changes", () => {
    const projection = launched();
    expect(
      projection.applyUpdate(SUBAGENT, {
        sessionUpdate: "tool_call",
        toolCallId: "bash-1",
        title: "ls",
        kind: "execute",
        status: "in_progress",
      }),
    ).toMatchObject([
      { type: "subagent_item", subagentId: SUBAGENT, item: { id: "tool:bash-1", seq: 0 } },
      { type: "item", item: { type: "subagent", steps: 1, currentStep: "ls" } },
    ]);
    expect(
      projection.applyUpdate(SUBAGENT, {
        sessionUpdate: "tool_call_update",
        toolCallId: "bash-1",
        content: [{ type: "content", content: { type: "text", text: "README.md" } }],
      }),
    ).toMatchObject([{ type: "subagent_item" }]);

    const say = (text: string) =>
      projection.applyUpdate(SUBAGENT, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
        messageId: "m1",
      });
    say("Found ");
    // The whole message, never a delta.
    expect(say("it")).toMatchObject([{ type: "subagent_item", item: { text: "Found it" } }]);
    expect(projection.subagentPage(SUBAGENT, 1)).toMatchObject({ items: [{ text: "Found it" }], hasMore: true });
  });

  it("keeps a subagent's prompt, plan, usage and settings out of the session's", () => {
    const projection = launched();
    const updates: SessionUpdate[] = [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "prompt" } },
      { sessionUpdate: "plan", entries: [{ content: "x", priority: "low", status: "pending" }] },
      { sessionUpdate: "usage_update", used: 10, size: 100 },
      { sessionUpdate: "config_option_update", configOptions: [] },
    ];
    expect(updates.flatMap((update) => projection.applyUpdate(SUBAGENT, update))).toEqual([]);
  });

  it("fails a subagent with its error, interrupting the call it was cut in", () => {
    const projection = launched();
    projection.applyUpdate(SUBAGENT, {
      sessionUpdate: "tool_call",
      toolCallId: "bash-1",
      title: "sleep 60",
      kind: "execute",
      status: "in_progress",
    });
    projection.applyUpdate("root", {
      sessionUpdate: "subagent_update",
      sessionId: SUBAGENT,
      state: { state: "idle", stopReason: "error", error: { code: -32603, message: "died (exit 1)" } },
    });
    expect(subagents(items(projection))).toMatchObject([{ status: "failed", report: "died (exit 1)" }]);
    expect(outline(subagentItems(projection, SUBAGENT))).toEqual(["sleep 60: interrupted"]);
    expect(projection.hasRunningWork).toBe(false);
  });
});
