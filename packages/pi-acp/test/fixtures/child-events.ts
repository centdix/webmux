/** A subagent's events as its `pi --mode rpc` prints them, for the scripted subagents of `subagents-extension.ts`. */

export type ChildEvent = { type: string } & Record<string, unknown>;

/** A subagent's answer, as its `pi --mode rpc` prints it. */
export function childText(text: string): ChildEvent[] {
  const message = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
  return [
    { type: "message_start", message },
    {
      type: "message_update",
      message,
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text, partial: message },
    },
    { type: "message_end", message },
  ];
}

/** A subagent's bash call as it starts, then as it ends, as its `pi --mode rpc` prints them. */
export function childBash(
  toolCallId: string,
  command: string,
  output: string,
): { start: ChildEvent[]; end: ChildEvent[] } {
  const toolCall = { type: "toolCall", id: toolCallId, name: "bash", arguments: { command } };
  const message = { role: "assistant", content: [toolCall], stopReason: "toolUse" };
  return {
    start: [
      { type: "message_start", message },
      {
        type: "message_update",
        message,
        assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall, partial: message },
      },
      { type: "message_end", message },
      { type: "tool_execution_start", toolCallId, toolName: "bash", args: { command } },
    ],
    end: [
      {
        type: "tool_execution_end",
        toolCallId,
        toolName: "bash",
        result: { content: [{ type: "text", text: output }], details: {} },
        isError: false,
      },
    ],
  };
}
