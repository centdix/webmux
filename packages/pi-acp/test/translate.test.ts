import { describe, expect, test } from "bun:test";
import type { PiModel } from "../src/pi-sdk";
import { configOptions, promptToPi, usageUpdate } from "../src/translate";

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
          { value: "off", name: "Thinking: off" },
          { value: "high", name: "Thinking: high" },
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
