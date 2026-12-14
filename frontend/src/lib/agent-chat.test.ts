import { describe, expect, it } from "vitest";
import {
  agentMessage,
  bashToolCall,
  chatSession,
  chatSnapshot,
  colourQuestion,
  editPermission,
  editToolCall,
  subagentToolCall,
  userMessage,
} from "../test-fixtures/agent-chat";
import {
  applyAgentChatEvent,
  applySubagentEvent,
  buildElicitationContent,
  chatSlashCommands,
  composerSendMode,
  diffLines,
  matchSlashCommands,
  mergeSubagentPage,
  olderHistoryCursor,
  pastSessionLabel,
  prependAgentChatHistory,
  splitPermissionOptions,
  subagentPreview,
  subagentResult,
  webmuxChatCommand,
} from "./agent-chat";

describe("subagent steps", () => {
  const PARENT = "agent-1";

  it("keeps subagent items out of the transcript and files them by launching call", () => {
    const state = chatSnapshot();
    const event = { type: "subagent_item", parentToolCallId: PARENT, item: bashToolCall(0, "b1", "ls") } as const;
    expect(applyAgentChatEvent(state, event)).toBe(state);
    const steps = applySubagentEvent({}, event);
    expect(steps[PARENT]?.map((item) => item.id)).toEqual(["tool:b1"]);
    const updated = applySubagentEvent(steps, { ...event, item: { ...bashToolCall(0, "b1", "ls"), status: "failed" } });
    expect(updated[PARENT]).toMatchObject([{ id: "tool:b1", status: "failed" }]);
  });

  it("replaces a subagent's text whole and forgets every step on a snapshot", () => {
    const message = (text: string) =>
      ({ type: "subagent_item", parentToolCallId: PARENT, item: agentMessage(0, text, "agent_message:m1") }) as const;
    const grown = applySubagentEvent(applySubagentEvent({}, message("Fou")), message("Found"));
    expect(grown[PARENT]).toMatchObject([{ text: "Found" }]);
    expect(applySubagentEvent(grown, { type: "snapshot", snapshot: chatSnapshot() })).toEqual({});
  });

  it("sets a subagent's new summary on its launch, and ignores one whose launch is not loaded", () => {
    const launch = subagentToolCall(1);
    const state = chatSnapshot({ items: [userMessage(0, "go"), launch] });
    const subagent = { agentType: "Explore", steps: 3, currentStep: "pwd", report: null, inBackground: false };
    const next = applyAgentChatEvent(state, {
      type: "subagent_summary",
      parentToolCallId: launch.toolCallId,
      subagent,
    });
    expect(next?.items[1]).toEqual({ ...launch, subagent });
    expect(next?.items[0]).toBe(state.items[0]);
    expect(applyAgentChatEvent(state, { type: "subagent_summary", parentToolCallId: "gone", subagent })).toBe(state);
  });

  it("merges a fetched page with the streamed steps in seq order, each step at its newest", () => {
    const page = [
      bashToolCall(0, "b1", "ls"),
      { ...bashToolCall(1, "b2", "pwd"), status: "in_progress" as const },
      agentMessage(2, "Found it", "agent_message:m1"),
      { ...bashToolCall(3, "b4", "id"), status: "completed" as const },
    ];
    const streamed = [
      { ...bashToolCall(1, "b2", "pwd"), status: "failed" as const },
      // Streamed before the page was read: older than the page's.
      agentMessage(2, "Fou", "agent_message:m1"),
      { ...bashToolCall(3, "b4", "id"), status: "in_progress" as const },
      bashToolCall(4, "b5", "whoami"),
    ];
    const merged = mergeSubagentPage(streamed, page);
    expect(merged.map((item) => [item.id, item.seq])).toEqual([
      ["tool:b1", 0],
      ["tool:b2", 1],
      ["agent_message:m1", 2],
      ["tool:b4", 3],
      ["tool:b5", 4],
    ]);
    expect(merged).toMatchObject([
      { status: "completed" },
      { status: "failed" },
      { text: "Found it" },
      { status: "completed" },
      { status: "completed" },
    ]);
    expect(mergeSubagentPage(undefined, page)).toEqual(page);
  });

  it("takes the handed back report, else the call's text result", () => {
    const call = editToolCall(1, { content: [{ type: "text", text: "From the call" }] });
    expect(subagentResult(call)).toBe("From the call");
    expect(
      subagentResult({
        ...call,
        subagent: { agentType: null, steps: 0, currentStep: null, report: "Handed back", inBackground: false },
      }),
    ).toBe("Handed back");
    expect(subagentResult(editToolCall(1))).toBeNull();
  });

  it("previews a report by its first line of text", () => {
    expect(subagentPreview("## Summary\n\nAll good")).toBe("Summary");
    expect(subagentPreview("```\nls\n```")).toBe("ls");
    expect(subagentPreview("<tools-used-before-summary>Bash</tools-used-before-summary>\nAll ran")).toBe("All ran");
    expect(subagentPreview(null)).toBeNull();
    expect(subagentPreview("  \n")).toBeNull();
  });
});

describe("applyAgentChatEvent", () => {
  it("drops events before the first snapshot", () => {
    expect(applyAgentChatEvent(null, { type: "text_delta", itemId: "agent:1", delta: "x" })).toBeNull();
  });

  it("replaces everything with a later snapshot from a new epoch", () => {
    const state = chatSnapshot({ items: [userMessage(0, "old"), agentMessage(1, "old answer")] });
    const reloaded = chatSnapshot({ epoch: "epoch-2", items: [userMessage(0, "replayed")], hasMore: true });
    const next = applyAgentChatEvent(state, { type: "snapshot", snapshot: reloaded });
    expect(next).toEqual(reloaded);
  });

  it("appends text deltas to the message they name", () => {
    const state = chatSnapshot({ items: [agentMessage(1, "Hel")] });
    const next = applyAgentChatEvent(state, { type: "text_delta", itemId: "agent:1", delta: "lo" });
    expect(next?.items[0]).toMatchObject({ text: "Hello" });
  });

  it("ignores a delta for an unknown item", () => {
    const state = chatSnapshot();
    expect(applyAgentChatEvent(state, { type: "text_delta", itemId: "nope", delta: "x" })).toBe(state);
  });

  it("upserts items by id and keeps them in seq order", () => {
    const state = chatSnapshot({ items: [userMessage(0, "go"), editToolCall(2, { status: "in_progress" })] });
    const updated = applyAgentChatEvent(state, { type: "item", item: editToolCall(2, { status: "completed" }) });
    expect(updated?.items).toHaveLength(2);
    expect(updated?.items[1]).toMatchObject({ status: "completed" });
    const inserted = applyAgentChatEvent(updated, { type: "item", item: agentMessage(1, "between") });
    expect(inserted?.items.map((item) => item.seq)).toEqual([0, 1, 2]);
  });

  it("tracks pending requests and drops them once answered", () => {
    const state = chatSnapshot();
    const asked = applyAgentChatEvent(state, { type: "item", item: editPermission(2) });
    expect(asked?.pending.map((item) => item.id)).toEqual(["perm:2"]);
    const answered = applyAgentChatEvent(asked, {
      type: "item",
      item: editPermission(2, { status: "selected", selectedOptionId: "allow" }),
    });
    expect(answered?.pending).toEqual([]);
    expect(answered?.items.at(-1)).toMatchObject({ status: "selected" });
  });

  it("does not insert an update to an item older than the loaded page", () => {
    const state = chatSnapshot({ items: [agentMessage(10, "recent")], hasMore: true });
    const next = applyAgentChatEvent(state, { type: "item", item: editToolCall(3) });
    expect(next?.items.map((item) => item.seq)).toEqual([10]);
  });

  it("replaces the session", () => {
    const next = applyAgentChatEvent(chatSnapshot(), { type: "session", session: chatSession({ running: true }) });
    expect(next?.session.running).toBe(true);
  });
});

describe("history paging", () => {
  it("prepends an older page of the same epoch", () => {
    const state = chatSnapshot({ items: [agentMessage(50, "new")], hasMore: true });
    expect(olderHistoryCursor(state)).toBe(50);
    const next = prependAgentChatHistory(state, {
      epoch: "epoch-1",
      items: [userMessage(48, "a"), agentMessage(49, "b")],
      hasMore: false,
    });
    expect(next?.items.map((item) => item.seq)).toEqual([48, 49, 50]);
    expect(olderHistoryCursor(next)).toBeNull();
  });

  it("drops a page from a previous epoch", () => {
    const state = chatSnapshot({ epoch: "epoch-2", items: [agentMessage(5, "x")], hasMore: true });
    const next = prependAgentChatHistory(state, { epoch: "epoch-1", items: [userMessage(1, "stale")], hasMore: false });
    expect(next).toBe(state);
  });
});

describe("matchSlashCommands", () => {
  const commands = chatSession().commands;

  it("lists commands matching a bare /prefix", () => {
    expect(matchSlashCommands(commands, "/").map((c) => c.name)).toEqual(["plan", "review", "status"]);
    expect(matchSlashCommands(commands, "/re").map((c) => c.name)).toEqual(["review"]);
  });

  it("stops once the command has arguments or for plain text", () => {
    expect(matchSlashCommands(commands, "/review now")).toEqual([]);
    expect(matchSlashCommands(commands, "hello")).toEqual([]);
  });
});

describe("webmux slash commands", () => {
  it("follows the adapter's commands, and replaces one of the same name", () => {
    const adapter = [...chatSession().commands, { name: "clear", description: "Adapter clear", inputHint: null }];
    const commands = chatSlashCommands(adapter);
    expect(commands.map((c) => c.name)).toEqual(["plan", "review", "status", "new", "clear", "resume"]);
    expect(commands.find((c) => c.name === "clear")?.description).toBe("Start a new session (same as /new)");
    expect(matchSlashCommands(commands, "/ne").map((c) => c.name)).toEqual(["new"]);
  });

  it("recognizes /new, /clear and /resume alone, not with arguments", () => {
    expect(webmuxChatCommand(" /new ")).toBe("new");
    expect(webmuxChatCommand("/clear")).toBe("new");
    expect(webmuxChatCommand("/resume")).toBe("resume");
    expect(webmuxChatCommand("/new thing")).toBeNull();
    expect(webmuxChatCommand("/review")).toBeNull();
  });

  it("names a past session by its title, else the start of its id", () => {
    const past = { sessionId: "0123456789abcdef", title: null, updatedAt: null, current: false };
    expect(pastSessionLabel(past)).toBe("01234567");
    expect(pastSessionLabel({ ...past, title: "Fix the build" })).toBe("Fix the build");
  });
});

describe("composerSendMode", () => {
  it("starts a turn while nothing runs", () => {
    expect(composerSendMode(null, false)).toBeNull();
    expect(composerSendMode(chatSession({ running: false }), true)).toBeNull();
  });

  it("steers by default while a turn runs, and queues with the alternate key", () => {
    const running = chatSession({ running: true, canSteer: true });
    expect(composerSendMode(running, false)).toBe("steer");
    expect(composerSendMode(running, true)).toBe("queue");
  });

  it("always queues for an agent that cannot steer", () => {
    const running = chatSession({ running: true, canSteer: false });
    expect(composerSendMode(running, false)).toBe("queue");
    expect(composerSendMode(running, true)).toBe("queue");
  });
});

describe("splitPermissionOptions", () => {
  it("separates allow and reject options", () => {
    const { allow, reject } = splitPermissionOptions(editPermission(1).options);
    expect(allow.map((o) => o.optionId)).toEqual(["allow", "allow_always"]);
    expect(reject.map((o) => o.optionId)).toEqual(["reject"]);
  });
});

describe("buildElicitationContent", () => {
  const { fields } = colourQuestion(1);

  it("is null while a required field is unanswered", () => {
    expect(buildElicitationContent(fields, {}, { question_0_custom: "note" })).toBeNull();
  });

  it("collects picked options and typed text, skipping empty optional fields", () => {
    expect(buildElicitationContent(fields, { question_0: ["Blue"] }, {})).toEqual({ question_0: "Blue" });
    expect(buildElicitationContent(fields, { question_0: ["Blue"] }, { question_0_custom: " navy " })).toEqual({
      question_0: "Blue",
      question_0_custom: "navy",
    });
  });

  it("types booleans, numbers and multi-selects", () => {
    const base = { title: null, description: null, required: true, options: [] };
    const content = buildElicitationContent(
      [
        { ...base, key: "ok", kind: "boolean" },
        { ...base, key: "count", kind: "integer" },
        { ...base, key: "tags", kind: "multi_select" },
      ],
      { ok: ["false"], tags: ["a", "b"] },
      { count: "3" },
    );
    expect(content).toEqual({ ok: false, count: 3, tags: ["a", "b"] });
    expect(buildElicitationContent([{ ...base, key: "count", kind: "integer" }], {}, { count: "1.5" })).toBeNull();
  });
});

describe("diffLines", () => {
  it("marks added, removed and unchanged lines", () => {
    expect(diffLines("a\nb\nc", "a\nx\nc")).toEqual([
      { kind: "context", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "x" },
      { kind: "context", text: "c" },
    ]);
  });

  it("shows a new file as all added", () => {
    expect(diffLines(null, "one\ntwo")).toEqual([
      { kind: "added", text: "one" },
      { kind: "added", text: "two" },
    ]);
  });
});
