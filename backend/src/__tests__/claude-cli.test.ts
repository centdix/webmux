import { describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildClaudeSessionFromText,
  ClaudeCliClient,
  encodeClaudeProjectDir,
  parseClaudeStreamLine,
} from "../adapters/claude-cli";

describe("claude-cli adapter", () => {
  it("encodes Claude project directories from cwd", () => {
    expect(encodeClaudeProjectDir("/tmp/worktrees/feature.one")).toBe("-tmp-worktrees-feature-one");
  });

  it("parses text deltas from Claude stream-json output", () => {
    expect(
      parseClaudeStreamLine(
        JSON.stringify({
          type: "stream_event",
          session_id: "session-1",
          event: {
            type: "content_block_delta",
            index: 2,
            delta: {
              type: "text_delta",
              text: "hello",
            },
          },
        }),
      ),
    ).toEqual({
      sessionId: "session-1",
      messageStart: null,
      blockStart: null,
      assistantDelta: {
        delta: "hello",
        blockIndex: 2,
      },
      blocks: [],
      completeSessionId: null,
      error: null,
    });
  });

  it("surfaces message_start and content_block_start so the client can key blocks", () => {
    expect(
      parseClaudeStreamLine(
        JSON.stringify({
          type: "stream_event",
          session_id: "session-1",
          event: { type: "message_start", message: { id: "msg_AAA", role: "assistant" } },
        }),
      )?.messageStart,
    ).toEqual({ messageId: "msg_AAA" });

    expect(
      parseClaudeStreamLine(
        JSON.stringify({
          type: "stream_event",
          session_id: "session-1",
          event: { type: "content_block_start", index: 3, content_block: { type: "text", text: "" } },
        }),
      )?.blockStart,
    ).toEqual({ index: 3 });
  });

  it("parses finalized text and tool blocks from Claude stream-json output", () => {
    expect(
      parseClaudeStreamLine(
        JSON.stringify({
          type: "assistant",
          session_id: "session-1",
          uuid: "assistant-1",
          message: {
            id: "msg_AAA",
            role: "assistant",
            content: [
              { type: "text", text: "Reading the file." },
              { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "/tmp/foo.txt" } },
            ],
          },
        }),
      )?.blocks,
    ).toEqual([
      {
        messageId: "msg_AAA",
        role: "assistant",
        kind: "text",
        text: "Reading the file.",
        createdAt: null,
      },
      {
        messageId: "msg_AAA",
        role: "assistant",
        kind: "toolUse",
        toolName: "Read",
        toolCallId: "tool-1",
        text: `{"file_path":"/tmp/foo.txt"}`,
        createdAt: null,
      },
    ]);

    expect(
      parseClaudeStreamLine(
        JSON.stringify({
          type: "user",
          session_id: "session-1",
          uuid: "tool-result-1",
          timestamp: "2026-04-14T15:00:02.000Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tool-1", content: "hello world" }],
          },
        }),
      )?.blocks,
    ).toEqual([
      {
        messageId: null,
        role: "user",
        kind: "toolResult",
        toolCallId: "tool-1",
        text: "hello world",
        createdAt: "2026-04-14T15:00:02.000Z",
      },
    ]);
  });

  it("parses thinking blocks and deltas from Claude stream-json output", () => {
    const start = parseClaudeStreamLine(
      JSON.stringify({
        type: "stream_event",
        session_id: "session-1",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
      }),
    );
    expect(start?.blockStart).toEqual({ index: 0 });
    expect(start?.blocks).toEqual([
      { messageId: null, role: "assistant", kind: "thinking", text: "", createdAt: null },
    ]);

    expect(
      parseClaudeStreamLine(
        JSON.stringify({
          type: "stream_event",
          session_id: "session-1",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Checking n=40", estimated_tokens: null },
          },
        }),
      )?.assistantDelta,
    ).toEqual({ delta: "Checking n=40", blockIndex: 0 });

    expect(
      parseClaudeStreamLine(
        JSON.stringify({
          type: "assistant",
          session_id: "session-1",
          uuid: "assistant-1",
          message: {
            id: "msg_AAA",
            role: "assistant",
            content: [{ type: "thinking", thinking: "Checking n=40.\n\n", signature: "sig" }],
          },
        }),
      )?.blocks,
    ).toEqual([{ messageId: "msg_AAA", role: "assistant", kind: "thinking", text: "Checking n=40.", createdAt: null }]);

    expect(
      parseClaudeStreamLine(
        JSON.stringify({
          type: "assistant",
          session_id: "session-1",
          uuid: "assistant-1",
          message: {
            id: "msg_AAA",
            role: "assistant",
            content: [{ type: "thinking", thinking: "", signature: "sig" }],
          },
        }),
      )?.blocks,
    ).toEqual([]);
  });

  it("parses errored result lines without completing the session", () => {
    expect(
      parseClaudeStreamLine(
        JSON.stringify({
          type: "result",
          session_id: "session-1",
          is_error: true,
          result: "API key is invalid",
        }),
      ),
    ).toEqual({
      sessionId: "session-1",
      messageStart: null,
      blockStart: null,
      assistantDelta: null,
      blocks: [],
      completeSessionId: null,
      error: "API key is invalid",
    });
  });

  it("builds a transcript from Claude session jsonl text", () => {
    const session = buildClaudeSessionFromText({
      path: "/tmp/session.jsonl",
      sessionId: "session-1",
      text: [
        JSON.stringify({
          type: "user",
          uuid: "user-1",
          timestamp: "2026-04-14T15:00:00.000Z",
          cwd: "/tmp/worktrees/claude-feature",
          gitBranch: "claude-feature",
          message: {
            role: "user",
            content: "Inspect the failing tests\n",
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "assistant-thinking",
          timestamp: "2026-04-14T15:00:01.000Z",
          message: {
            id: "msg_A",
            role: "assistant",
            stop_reason: null,
            content: [{ type: "text", text: "Let me inspect that." }],
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "assistant-1",
          timestamp: "2026-04-14T15:00:05.000Z",
          message: {
            id: "msg_B",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "The failure comes from the stale snapshot." }],
          },
        }),
      ].join("\n"),
    });

    expect(session).toEqual({
      sessionId: "session-1",
      cwd: "/tmp/worktrees/claude-feature",
      path: "/tmp/session.jsonl",
      gitBranch: "claude-feature",
      createdAt: "2026-04-14T15:00:00.000Z",
      lastSeenAt: "2026-04-14T15:00:05.000Z",
      messages: [
        {
          id: "user-1",
          turnId: "user-1",
          role: "user",
          kind: "text",
          text: "Inspect the failing tests",
          createdAt: "2026-04-14T15:00:00.000Z",
        },
        {
          id: "msg_A:0",
          turnId: "user-1",
          role: "assistant",
          kind: "text",
          text: "Let me inspect that.",
          createdAt: "2026-04-14T15:00:01.000Z",
        },
        {
          id: "msg_B:0",
          turnId: "user-1",
          role: "assistant",
          kind: "text",
          text: "The failure comes from the stale snapshot.",
          createdAt: "2026-04-14T15:00:05.000Z",
        },
      ],
    });
  });

  it("surfaces non-empty thinking blocks with the live block index", () => {
    const session = buildClaudeSessionFromText({
      path: "/tmp/session.jsonl",
      sessionId: "session-3",
      text: [
        JSON.stringify({
          type: "user",
          uuid: "user-1",
          timestamp: "2026-04-14T15:00:00.000Z",
          cwd: "/tmp",
          message: { role: "user", content: "Think it through" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "assistant-1a",
          timestamp: "2026-04-14T15:00:01.000Z",
          message: {
            id: "msg_A",
            role: "assistant",
            content: [{ type: "thinking", thinking: "", signature: "sig" }],
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "assistant-1b",
          timestamp: "2026-04-14T15:00:02.000Z",
          message: {
            id: "msg_A",
            role: "assistant",
            content: [{ type: "thinking", thinking: "Weighing the options.\n\n", signature: "sig" }],
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "assistant-1c",
          timestamp: "2026-04-14T15:00:03.000Z",
          message: { id: "msg_A", role: "assistant", content: [{ type: "text", text: "Done." }] },
        }),
      ].join("\n"),
    });

    expect(session.messages.slice(1)).toEqual([
      {
        id: "msg_A:1",
        turnId: "user-1",
        role: "assistant",
        kind: "thinking",
        text: "Weighing the options.",
        createdAt: "2026-04-14T15:00:02.000Z",
      },
      {
        id: "msg_A:2",
        turnId: "user-1",
        role: "assistant",
        kind: "text",
        text: "Done.",
        createdAt: "2026-04-14T15:00:03.000Z",
      },
    ]);
  });

  it("surfaces tool_use and tool_result blocks as intermediate messages", () => {
    const session = buildClaudeSessionFromText({
      path: "/tmp/session.jsonl",
      sessionId: "session-2",
      text: [
        JSON.stringify({
          type: "user",
          uuid: "user-1",
          timestamp: "2026-04-14T15:00:00.000Z",
          cwd: "/tmp",
          message: { role: "user", content: "Read foo.txt" },
        }),
        // A single message split across per-block records (as Claude persists
        // them): the text and the tool_use share message id `msg_A` and must be
        // indexed 0 and 1 within that message.
        JSON.stringify({
          type: "assistant",
          uuid: "assistant-1a",
          timestamp: "2026-04-14T15:00:01.000Z",
          message: {
            id: "msg_A",
            role: "assistant",
            stop_reason: null,
            content: [{ type: "text", text: "Reading the file." }],
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "assistant-1b",
          timestamp: "2026-04-14T15:00:01.500Z",
          message: {
            id: "msg_A",
            role: "assistant",
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "/tmp/foo.txt" } }],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "tool-result-1",
          timestamp: "2026-04-14T15:00:02.000Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tool-1", content: "hello world" }],
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "assistant-2",
          timestamp: "2026-04-14T15:00:03.000Z",
          message: {
            id: "msg_B",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "It says hello world." }],
          },
        }),
      ].join("\n"),
    });

    expect(session.messages).toEqual([
      {
        id: "user-1",
        turnId: "user-1",
        role: "user",
        kind: "text",
        text: "Read foo.txt",
        createdAt: "2026-04-14T15:00:00.000Z",
      },
      {
        id: "msg_A:0",
        turnId: "user-1",
        role: "assistant",
        kind: "text",
        text: "Reading the file.",
        createdAt: "2026-04-14T15:00:01.000Z",
      },
      {
        id: "msg_A:1",
        turnId: "user-1",
        role: "assistant",
        kind: "toolUse",
        toolName: "Read",
        toolCallId: "tool-1",
        text: `{"file_path":"/tmp/foo.txt"}`,
        createdAt: "2026-04-14T15:00:01.500Z",
      },
      {
        id: "tool_result:tool-1",
        turnId: "user-1",
        role: "user",
        kind: "toolResult",
        toolCallId: "tool-1",
        text: "hello world",
        createdAt: "2026-04-14T15:00:02.000Z",
      },
      {
        id: "msg_B:0",
        turnId: "user-1",
        role: "assistant",
        kind: "text",
        text: "It says hello world.",
        createdAt: "2026-04-14T15:00:03.000Z",
      },
    ]);
  });

  it("asks the claude CLI for summarized thinking", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "webmux-fake-claude-"));
    const argsPath = join(binDir, "args.txt");
    writeFileSync(join(binDir, "claude"), `#!/bin/sh\ncat >/dev/null\necho "$@" > ${argsPath}\n`);
    chmodSync(join(binDir, "claude"), 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}:${originalPath}`;
    try {
      const handle = new ClaudeCliClient().sendMessage({ cwd: binDir, prompt: "hello" }, { onError: () => {} });
      await handle.completion;

      expect(await Bun.file(argsPath).text()).toContain('--settings {"showThinkingSummaries":true}');
    } finally {
      process.env.PATH = originalPath;
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it("reports a failing claude run through onError without an unhandled rejection", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "webmux-fake-claude-"));
    writeFileSync(join(binDir, "claude"), "#!/bin/sh\ncat >/dev/null\necho 'not logged in' >&2\nexit 1\n");
    chmodSync(join(binDir, "claude"), 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}:${originalPath}`;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const errors: string[] = [];
      const handle = new ClaudeCliClient().sendMessage(
        { cwd: binDir, prompt: "hello" },
        { onError: (message) => errors.push(message) },
      );
      await handle.completion;
      await Bun.sleep(10);

      expect(errors).toEqual(["not logged in"]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      process.env.PATH = originalPath;
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});
