import type { AgentChatItem, AgentChatSession, AgentChatSnapshot } from "../lib/types";

/** Chat items shaped after the ACP spike recordings (backend/src/__tests__/fixtures/acp). */

export type ItemOf<T extends AgentChatItem["type"]> = Extract<AgentChatItem, { type: T }>;

export function chatSession(overrides: Partial<AgentChatSession> = {}): AgentChatSession {
  return {
    agent: "claude",
    sessionId: "45aa0f02-1511-4cfd-af61-8450edf2b2fa",
    adapter: "ready",
    error: null,
    running: false,
    activeTurnId: null,
    activeTurnStartedAt: null,
    lastStopReason: "end_turn",
    waiting: false,
    canSteer: true,
    queued: [],
    queuePaused: false,
    configOptions: [
      {
        type: "select",
        id: "mode",
        name: "Mode",
        description: null,
        category: "mode",
        currentValue: "auto",
        options: [
          { value: "auto", name: "Auto", description: null, group: null },
          { value: "plan", name: "Plan", description: null, group: null },
        ],
      },
      {
        type: "select",
        id: "model",
        name: "Model",
        description: "AI model to use",
        category: "model",
        currentValue: "opus",
        options: [
          { value: "opus", name: "Opus 5.5", description: null, group: null },
          { value: "sonnet", name: "Sonnet 5.5", description: null, group: null },
        ],
      },
    ],
    commands: [
      { name: "plan", description: "Turn plan mode on.", inputHint: null },
      { name: "review", description: "Review uncommitted changes.", inputHint: "optional review instructions" },
      { name: "status", description: "Display session configuration.", inputHint: null },
    ],
    usage: null,
    ...overrides,
  };
}

export function userMessage(seq: number, text: string, turnId = `turn-${seq}`): ItemOf<"user_message"> {
  return { id: `user:${turnId}`, seq, turnId, type: "user_message", text, attachments: [] };
}

export function agentMessage(seq: number, text: string, id = `agent:${seq}`): ItemOf<"agent_message"> {
  return { id, seq, turnId: "turn-1", type: "agent_message", text };
}

export function editToolCall(seq: number, overrides: Partial<ItemOf<"tool_call">> = {}): ItemOf<"tool_call"> {
  return {
    id: "tool:toolu_01DTLQUNms4W4LrBf9hYu8eM",
    seq,
    turnId: "turn-1",
    type: "tool_call",
    toolCallId: "toolu_01DTLQUNms4W4LrBf9hYu8eM",
    name: "Edit",
    title: "Edit math.ts",
    kind: "edit",
    status: "completed",
    content: [
      {
        type: "diff",
        path: "/workspace/repo/math.ts",
        oldText: "  return a + b;\n}",
        newText: "  return a + b;\n}\n\nexport function mul(a: number, b: number) {\n  return a * b;\n}",
      },
    ],
    locations: [{ path: "/workspace/repo/math.ts", line: null }],
    rawInput: { file_path: "/workspace/repo/math.ts" },
    rawOutput: null,
    subagent: null,
    ...overrides,
  };
}

export function unknownToolCall(seq: number): ItemOf<"tool_call"> {
  return {
    id: "tool:mcp_1",
    seq,
    turnId: "turn-1",
    type: "tool_call",
    toolCallId: "mcp_1",
    name: "mcp__linear__get_issue",
    title: "mcp__linear__get_issue",
    kind: "other",
    status: "completed",
    content: [],
    locations: [],
    rawInput: { issueId: "ENG-42" },
    rawOutput: "Issue ENG-42: Fix the login form",
    subagent: null,
  };
}

/** A Claude Agent call, shaped after `claude-subagent-load.jsonl`. */
export function subagentToolCall(seq: number, overrides: Partial<ItemOf<"tool_call">> = {}): ItemOf<"tool_call"> {
  return {
    id: "tool:toolu_014Wv3X63LShzB8PzmgNZ7Xp",
    seq,
    turnId: "turn-1",
    type: "tool_call",
    toolCallId: "toolu_014Wv3X63LShzB8PzmgNZ7Xp",
    name: "Agent",
    title: "Inspect repo",
    kind: "think",
    status: "in_progress",
    content: [],
    locations: [],
    rawInput: { description: "Inspect repo", subagent_type: "general-purpose" },
    rawOutput: undefined,
    subagent: {
      agentType: "general-purpose",
      steps: 2,
      currentStep: "wc -l README.md",
      report: null,
      inBackground: false,
    },
    ...overrides,
  };
}

export function bashToolCall(seq: number, id: string, title: string): ItemOf<"tool_call"> {
  return {
    id: `tool:${id}`,
    seq,
    turnId: "turn-1",
    type: "tool_call",
    toolCallId: id,
    name: "Bash",
    title,
    kind: "execute",
    status: "completed",
    content: [{ type: "text", text: "README.md" }],
    locations: [],
    rawInput: { command: title },
    rawOutput: undefined,
    subagent: null,
  };
}

export function planApproval(
  seq: number,
  overrides: Partial<ItemOf<"permission_request">> = {},
): ItemOf<"permission_request"> {
  return {
    id: "perm:1",
    seq,
    turnId: "turn-1",
    type: "permission_request",
    toolCallId: "toolu_0127e2ifTgW1oDVncyt18YiQ",
    title: "Approve Plan",
    toolKind: "switch_mode",
    content: [],
    rawInput: null,
    plan: "# Add `mul(a, b)` to math.ts\n\n1. Append `mul` next to `add`.",
    options: [
      { optionId: "exit-plan-default", name: "Yes, manually approve edits", kind: "allow_once" },
      { optionId: "exit-plan-auto", name: "Yes, and use auto mode", kind: "allow_always" },
      { optionId: "reject", name: "No, keep planning", kind: "reject_once" },
    ],
    status: "pending",
    selectedOptionId: null,
    ...overrides,
  };
}

export function editPermission(
  seq: number,
  overrides: Partial<ItemOf<"permission_request">> = {},
): ItemOf<"permission_request"> {
  return {
    id: "perm:2",
    seq,
    turnId: "turn-1",
    type: "permission_request",
    toolCallId: "toolu_01DTLQUNms4W4LrBf9hYu8eM",
    title: "Edit math.ts",
    toolKind: "edit",
    content: [{ type: "diff", path: "/workspace/repo/math.ts", oldText: "a\n", newText: "a\nb\n" }],
    rawInput: null,
    plan: null,
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "allow_always", name: "Always Allow", kind: "allow_always" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
    status: "pending",
    selectedOptionId: null,
    ...overrides,
  };
}

export function colourQuestion(seq: number, overrides: Partial<ItemOf<"elicitation">> = {}): ItemOf<"elicitation"> {
  return {
    id: "elicit:0",
    seq,
    turnId: "turn-1",
    type: "elicitation",
    toolCallId: "toolu_01NB9GqgB3CkBvHGKgqcf65p",
    message: "What is your favourite colour?",
    fields: [
      {
        key: "question_0",
        kind: "string",
        title: "Colour",
        description: null,
        required: true,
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
    ],
    status: "pending",
    answer: null,
    ...overrides,
  };
}

export function chatSnapshot(overrides: Partial<AgentChatSnapshot> = {}): AgentChatSnapshot {
  return {
    epoch: "epoch-1",
    session: chatSession(),
    items: [userMessage(0, "Add mul to math.ts", "turn-1"), agentMessage(1, "Sure.")],
    hasMore: false,
    pending: [],
    ...overrides,
  };
}
