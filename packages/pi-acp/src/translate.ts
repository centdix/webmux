/** Pure translations between pi's values and ACP's, shared by the live stream and the `session/load` replay. */
import { isAbsolute, resolve } from "node:path";
import type {
  AvailableCommand,
  ContentBlock,
  SessionConfigOption,
  SessionUpdate,
  ToolCallContent,
  ToolCallLocation,
  ToolCallStatus,
  ToolKind,
} from "@agentclientprotocol/sdk";
import type {
  AgentMessage,
  AgentSessionEvent,
  ExtensionError,
  PiCommand,
  PiImage,
  PiModel,
  SessionEntry,
  ThinkingLevel,
} from "./pi-sdk";

export const MODEL_CONFIG_ID = "model";
export const THOUGHT_LEVEL_CONFIG_ID = "thought_level";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An ACP prompt as pi takes it: the text, with links inlined, and the images. */
export function promptToPi(blocks: readonly ContentBlock[]): { text: string; images: PiImage[] } {
  let text = "";
  const images: PiImage[] = [];
  for (const block of blocks) {
    if (block.type === "text") text += block.text;
    else if (block.type === "resource_link") text += `\n[Context] ${block.uri}`;
    else if (block.type === "image") images.push({ type: "image", data: block.data, mimeType: block.mimeType });
  }
  return { text, images };
}

export function toolKind(toolName: string): ToolKind {
  switch (toolName) {
    case "read":
      return "read";
    case "edit":
    case "write":
      return "edit";
    case "bash":
      return "execute";
    default:
      return "other";
  }
}

export function isFileMutation(toolName: string): boolean {
  return toolName === "edit" || toolName === "write";
}

/** The file a tool works on, absolute. */
export function toolPath(args: unknown, cwd: string): string | null {
  if (!isRecord(args)) return null;
  const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : null;
  if (path === null) return null;
  return isAbsolute(path) ? path : resolve(cwd, path);
}

export function toolLocations(toolName: string, args: unknown, cwd: string, line?: number): ToolCallLocation[] {
  const path = toolPath(args, cwd);
  if (path === null) return [];
  const offset = toolName === "read" && isRecord(args) && typeof args.offset === "number" ? args.offset : line;
  return [offset === undefined ? { path } : { path, line: offset }];
}

function bashCommand(args: unknown): string | null {
  return isRecord(args) && typeof args.command === "string" && args.command.trim() ? args.command : null;
}

/** A tool call as it starts. Bash shows as a terminal whose output streams in `_meta.terminal_output`. */
export function toolCallStart(input: {
  toolCallId: string;
  toolName: string;
  args: unknown;
  status: ToolCallStatus;
  cwd: string;
}): SessionUpdate {
  const { toolCallId, toolName, args, status, cwd } = input;
  const base = { sessionUpdate: "tool_call", toolCallId, name: toolName, kind: toolKind(toolName), status } as const;
  if (toolName === "bash") {
    return {
      ...base,
      title: bashCommand(args) ?? toolName,
      rawInput: args,
      content: [{ type: "terminal", terminalId: toolCallId }],
      _meta: { terminal_info: { terminal_id: toolCallId, cwd } },
    };
  }
  return { ...base, title: toolName, rawInput: args, locations: toolLocations(toolName, args, cwd) };
}

/** Bash output since the last update, and on completion its exit. */
export function bashOutputUpdate(input: {
  toolCallId: string;
  delta: string;
  status: ToolCallStatus;
  exitCode: number | null;
}): SessionUpdate {
  const { toolCallId, delta, status, exitCode } = input;
  return {
    sessionUpdate: "tool_call_update",
    toolCallId,
    status,
    _meta: {
      ...(delta ? { terminal_output: { terminal_id: toolCallId, data: delta } } : {}),
      ...(exitCode === null ? {} : { terminal_exit: { terminal_id: toolCallId, exit_code: exitCode, signal: null } }),
    },
  };
}

/** The text of a tool result (`{ content: [...] }`), live or stored. */
export function toolResultText(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result.content)) return "";
  return result.content.map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : "")).join("");
}

/** pi's bash reports its exit code in `structuredContent`; a stored result only says whether it failed. */
export function bashExitCode(result: unknown, isError: boolean): number {
  const structured = isRecord(result) ? result.structuredContent : undefined;
  if (isRecord(structured) && typeof structured.exit_code === "number") return structured.exit_code;
  return isError ? 1 : 0;
}

/** The text of message chunks, in order. */
export function chunkText(updates: readonly SessionUpdate[]): string {
  return updates
    .map((update) => ("content" in update && update.content && "text" in update.content ? update.content.text : ""))
    .join("");
}

export function textContent(text: string): ToolCallContent[] {
  return text ? [{ type: "content", content: { type: "text", text } }] : [];
}

type DiffContent = Extract<ToolCallContent, { type: "diff" }>;

/** An edit's unified patch as a diff of the hunks it changed: the lines around the change, not the whole file. */
function patchDiff(path: string, patch: string): DiffContent | null {
  let oldText = "";
  let newText = "";
  for (const line of patch.split("\n")) {
    if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("@@") || line.startsWith("\\")) continue;
    if (line.startsWith(" ") || line.startsWith("-")) oldText += `${line.slice(1)}\n`;
    if (line.startsWith(" ") || line.startsWith("+")) newText += `${line.slice(1)}\n`;
  }
  return oldText === newText ? null : { type: "diff", path, oldText, newText };
}

/** A file change from what pi stored: a write's content, an edit's patch (`details.patch`). */
export function storedDiff(toolName: string, args: unknown, result: unknown, cwd: string): DiffContent | null {
  const path = toolPath(args, cwd);
  if (path === null) return null;
  if (toolName === "write") {
    return isRecord(args) && typeof args.content === "string"
      ? { type: "diff", path, oldText: null, newText: args.content }
      : null;
  }
  const details = isRecord(result) ? result.details : undefined;
  if (toolName !== "edit" || !isRecord(details) || typeof details.patch !== "string") return null;
  return patchDiff(path, details.patch);
}

/** A finished tool call: what the live stream shows once it ends, from its arguments and result. */
function finishedToolCall(input: {
  toolCallId: string;
  toolName: string;
  args: unknown;
  result: unknown;
  isError: boolean;
  cwd: string;
}): SessionUpdate[] {
  const { toolCallId, toolName, args, result, isError, cwd } = input;
  const status = isError ? "failed" : "completed";
  const start = toolCallStart({ toolCallId, toolName, args, status, cwd });
  if (toolName === "bash") {
    const exitCode = bashExitCode(result, isError);
    return [start, bashOutputUpdate({ toolCallId, delta: toolResultText(result), status, exitCode })];
  }
  const diff = isError ? null : storedDiff(toolName, args, result, cwd);
  return [
    start,
    {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status,
      ...(diff ? { content: [diff] } : { content: textContent(toolResultText(result)), rawOutput: result }),
    },
  ];
}

function userContent(message: AgentMessage): ContentBlock[] {
  if (message.role !== "user") return [];
  if (typeof message.content === "string") return message.content ? [{ type: "text", text: message.content }] : [];
  return message.content.flatMap((block): ContentBlock[] =>
    block.type === "text"
      ? [{ type: "text", text: block.text }]
      : [{ type: "image", data: block.data, mimeType: block.mimeType }],
  );
}

export type NoticeSeverity = "info" | "warning" | "error";

/**
 * `_meta.webmux.notice` of an `agent_message_chunk`: webmux shows the text as a notice, not as the assistant's words.
 * `customType` is set for an extension's custom message.
 */
export interface WebmuxNotice {
  severity: NoticeSeverity;
  customType?: string;
}

export function noticeUpdate(text: string, notice: WebmuxNotice, messageId: string): SessionUpdate {
  return {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    messageId,
    _meta: { webmux: { notice } },
  };
}

/** What pi tells the user about its own work (retries, compaction) as a notice; null for the other events. A failed
 *  compaction fails the turn instead. */
export function eventNotice(event: AgentSessionEvent): { text: string; severity: NoticeSeverity } | null {
  switch (event.type) {
    case "auto_retry_start": {
      const seconds = Math.max(1, Math.round(event.delayMs / 1000));
      const reason = event.errorMessage.trim();
      return {
        text: `Retrying (attempt ${event.attempt}/${event.maxAttempts}, waiting ${seconds}s)${reason ? `: ${reason}` : ""}`,
        severity: "warning",
      };
    }
    case "compaction_start":
      return event.reason === "manual" ? null : { text: "Context nearly full: compacting it.", severity: "info" };
    case "compaction_end":
      return event.result
        ? { text: `Context compacted (${event.result.tokensBefore} tokens before).`, severity: "info" }
        : null;
    default:
      return null;
  }
}

export function extensionErrorText(error: ExtensionError): string {
  if (error.event === "command") return `/${error.extensionPath.replace(/^command:/, "")} failed: ${error.error}`;
  if (error.event === "skill_expansion") return `Skill "${error.extensionPath}" could not be loaded: ${error.error}`;
  return `Extension "${error.extensionPath}" error: ${error.error}`;
}

/** An extension's custom message as a notice, live or stored; null when pi does not show it (`display: false`). */
export function customMessageNotice(
  message: { customType: string; content: string | readonly { type: string; text?: string }[]; display: boolean },
  messageId: string,
): SessionUpdate | null {
  if (!message.display) return null;
  const text = (
    typeof message.content === "string" ? message.content : toolResultText({ content: message.content })
  ).trim();
  return text ? noticeUpdate(text, { severity: "info", customType: message.customType }, messageId) : null;
}

/** The updates that show a stored session again: its messages in order, each tool call when its result is in. A
 *  call that never got one (its run was stopped) shows as failed once the conversation moves on. */
export function replayUpdates(entries: readonly SessionEntry[], cwd: string): SessionUpdate[] {
  const updates: SessionUpdate[] = [];
  const pending = new Map<string, { toolName: string; args: unknown }>();
  const failPending = (): void => {
    for (const [toolCallId, { toolName, args }] of pending) {
      updates.push(toolCallStart({ toolCallId, toolName, args, status: "failed", cwd }));
    }
    pending.clear();
  };
  for (const entry of entries) {
    if (entry.type === "custom_message") {
      const notice = customMessageNotice(entry, entry.id);
      if (notice) updates.push(notice);
      continue;
    }
    if (entry.type !== "message") continue;
    const { message } = entry;
    const messageId = entry.id;
    if (message.role === "user" || message.role === "assistant") failPending();
    if (message.role === "user") {
      for (const content of userContent(message)) {
        updates.push({ sessionUpdate: "user_message_chunk", content, messageId });
      }
    } else if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "thinking" && block.thinking) {
          updates.push({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: block.thinking },
            messageId,
          });
        } else if (block.type === "text" && block.text) {
          updates.push({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: block.text },
            messageId,
          });
        } else if (block.type === "toolCall") {
          pending.set(block.id, { toolName: block.name, args: block.arguments });
        }
      }
    } else if (message.role === "toolResult") {
      updates.push(
        ...finishedToolCall({
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          args: pending.get(message.toolCallId)?.args,
          result: message,
          isError: message.isError,
          cwd,
        }),
      );
      pending.delete(message.toolCallId);
    }
  }
  failPending();
  return updates;
}

/** How full the context window is, and what the session cost, or null while pi does not know. */
export function usageUpdate(stats: {
  cost: number;
  contextUsage?: { tokens: number | null; contextWindow: number };
}): SessionUpdate | null {
  const used = stats.contextUsage?.tokens;
  const size = stats.contextUsage?.contextWindow;
  if (typeof used !== "number" || typeof size !== "number" || size <= 0) return null;
  const update = { sessionUpdate: "usage_update", used, size } as const;
  return stats.cost > 0 ? { ...update, cost: { amount: stats.cost, currency: "USD" } } : update;
}

export function modelValue(model: Pick<PiModel, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

function modelName(model: Pick<PiModel, "provider" | "id" | "name">): string {
  const name = model.name.trim() || model.id;
  return name === model.id ? `${model.id} (${model.provider})` : `${model.provider}/${name}`;
}

/** The model and thinking level pickers. The current model is offered even when it is no longer available. */
export function configOptions(input: {
  models: readonly PiModel[];
  model: PiModel | undefined;
  thinkingLevels: readonly ThinkingLevel[];
  thinkingLevel: ThinkingLevel;
}): SessionConfigOption[] {
  const { model, thinkingLevel } = input;
  const models =
    model && !input.models.some((entry) => modelValue(entry) === modelValue(model))
      ? [...input.models, model]
      : input.models;
  const thinking: SessionConfigOption = {
    type: "select",
    id: THOUGHT_LEVEL_CONFIG_ID,
    category: "thought_level",
    name: "Thinking",
    description: "Set the reasoning effort for this session",
    currentValue: thinkingLevel,
    options: input.thinkingLevels.map((level) => ({ value: level, name: level })),
  };
  if (!model) return [thinking];
  return [
    {
      type: "select",
      id: MODEL_CONFIG_ID,
      category: "model",
      name: "Model",
      description: "Select the model for this session",
      currentValue: modelValue(model),
      options: models.map((entry) => ({ value: modelValue(entry), name: modelName(entry) })),
    },
    thinking,
  ];
}

/** The one command the adapter runs itself; pi runs the others when it gets them as a prompt. */
const COMPACT_COMMAND: AvailableCommand = {
  name: "compact",
  description: "Manually compact the session context",
  input: { hint: "optional custom instructions" },
};

/** The `/` commands the client offers: `/compact`, then pi's (extension commands, prompt templates, skills). */
export function availableCommandsUpdate(commands: readonly PiCommand[]): SessionUpdate {
  const seen = new Set([COMPACT_COMMAND.name]);
  const availableCommands = [COMPACT_COMMAND];
  for (const command of commands) {
    if (seen.has(command.name)) continue;
    seen.add(command.name);
    availableCommands.push({
      name: command.name,
      description: command.description?.trim() || `(${command.source})`,
      // pi does not say which commands take arguments; with an input, a client lets the user type some.
      input: { hint: command.argumentHint ?? "optional arguments" },
    });
  }
  return { sessionUpdate: "available_commands_update", availableCommands };
}

/** The custom instructions of a `/compact` prompt (undefined for none); null when the prompt is something else. */
export function parseCompact(text: string): { instructions: string | undefined } | null {
  const match = /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  return { instructions: match[1]?.trim() || undefined };
}
