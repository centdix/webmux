import { describe, expect, test } from "bun:test";
import type { PiModel, SessionEntry } from "../src/pi-sdk";
import { choiceKind } from "../src/dialogs";
import { configOptions, eventNotice, parseCompact, promptToPi, replayUpdates, usageUpdate } from "../src/translate";

function model(provider: string, id: string, name: string): PiModel {
  return {
    provider,
    id,
    name,
    api: "faux",
    baseUrl: "",
    reasoning: false,
    input: ["text"],
    contextWindow: 1,
    maxTokens: 1,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

describe("usageUpdate", () => {
  test("reports the cost once there is one", () => {
    expect(usageUpdate({ cost: 0.25, contextUsage: { tokens: 1200, contextWindow: 200_000 } })).toEqual({
      sessionUpdate: "usage_update",
      used: 1200,
      size: 200_000,
      cost: { amount: 0.25, currency: "USD" },
    });
    expect(usageUpdate({ cost: 0, contextUsage: { tokens: 1200, contextWindow: 200_000 } })).toEqual({
      sessionUpdate: "usage_update",
      used: 1200,
      size: 200_000,
    });
  });

  test("reports nothing while pi does not know the context size", () => {
    expect(usageUpdate({ cost: 1, contextUsage: { tokens: null, contextWindow: 200_000 } })).toBeNull();
    expect(usageUpdate({ cost: 1 })).toBeNull();
  });
});

describe("configOptions", () => {
  test("offers the current model even when it is no longer available", () => {
    const options = configOptions({
      models: [model("anthropic", "sonnet", "Claude Sonnet")],
      model: model("openai", "gpt", "gpt"),
      thinkingLevels: ["off", "high"],
      thinkingLevel: "high",
    });
    expect(options).toEqual([
      {
        type: "select",
        id: "model",
        category: "model",
        name: "Model",
        description: "Select the model for this session",
        currentValue: "openai/gpt",
        options: [
          { value: "anthropic/sonnet", name: "anthropic/Claude Sonnet" },
          { value: "openai/gpt", name: "gpt (openai)" },
        ],
      },
      {
        type: "select",
        id: "thought_level",
        category: "thought_level",
        name: "Thinking",
        description: "Set the reasoning effort for this session",
        currentValue: "high",
        options: [
          { value: "off", name: "off" },
          { value: "high", name: "high" },
        ],
      },
    ]);
  });
});

test("promptToPi inlines links and keeps images", () => {
  expect(
    promptToPi([
      { type: "text", text: "look at" },
      { type: "resource_link", uri: "file:///a.ts", name: "a.ts" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]),
  ).toEqual({
    text: "look at\n[Context] file:///a.ts",
    images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
  });
});

describe("replayUpdates", () => {
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const base = { parentId: null, timestamp: "2026-12-14T00:00:00.000Z" };

  test("shows a write as a new file, and a call left without a result as failed", () => {
    const entries: SessionEntry[] = [
      { ...base, id: "u1", type: "message", message: { role: "user", content: "write it", timestamp: 1 } },
      {
        ...base,
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "w1", name: "write", arguments: { path: "new.txt", content: "hello\n" } },
            { type: "toolCall", id: "b1", name: "bash", arguments: { command: "sleep 9" } },
          ],
          api: "faux",
          provider: "faux",
          model: "faux-1",
          usage,
          stopReason: "aborted",
          timestamp: 2,
        },
      },
      {
        ...base,
        id: "r1",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "w1",
          toolName: "write",
          content: [{ type: "text", text: "Wrote new.txt" }],
          isError: false,
          timestamp: 3,
        },
      },
      { ...base, id: "u2", type: "message", message: { role: "user", content: "stop", timestamp: 4 } },
    ];
    const updates = replayUpdates(entries, "/repo");
    expect(updates.map((update) => update.sessionUpdate)).toEqual([
      "user_message_chunk",
      "tool_call",
      "tool_call_update",
      "tool_call",
      "user_message_chunk",
    ]);
    expect(updates[2]).toMatchObject({
      status: "completed",
      content: [{ type: "diff", path: "/repo/new.txt", oldText: null, newText: "hello\n" }],
    });
    expect(updates[3]).toMatchObject({ toolCallId: "b1", kind: "execute", status: "failed", title: "sleep 9" });
  });
});

describe("parseCompact", () => {
  test("takes /compact and its instructions, and nothing else", () => {
    expect(parseCompact("/compact")).toEqual({ instructions: undefined });
    expect(parseCompact("  /compact keep the API notes \n")).toEqual({ instructions: "keep the API notes" });
    expect(parseCompact("/compaction")).toBeNull();
    expect(parseCompact("please /compact")).toBeNull();
  });
});

describe("eventNotice", () => {
  test("tells about retries and automatic compaction, not about a manual one starting or a failed one", () => {
    expect(
      eventNotice({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 200, errorMessage: "overloaded" }),
    ).toEqual({ text: "Retrying (attempt 1/3, waiting 1s): overloaded", severity: "warning" });
    expect(eventNotice({ type: "compaction_start", reason: "threshold" })?.severity).toBe("info");
    expect(eventNotice({ type: "compaction_start", reason: "manual" })).toBeNull();
    expect(
      eventNotice({
        type: "compaction_end",
        reason: "overflow",
        result: undefined,
        aborted: false,
        willRetry: false,
        errorMessage: "too big",
      }),
    ).toBeNull();
  });
});

test("choiceKind sets declining choices apart", () => {
  expect(choiceKind("Allow")).toBe("allow_once");
  expect(choiceKind("No, skip it")).toBe("reject_once");
  expect(choiceKind("Don't run")).toBe("reject_once");
});
