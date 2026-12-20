/**
 * The background subagents of a user's extension (`agents.ts`), which tells of them on pi's event bus, shown as
 * claude-agent-acp shows a background `Agent` call: the launch call carries `_meta.webmux.subagent`, the subagent's
 * messages and tool calls carry `_meta.webmux.parentToolCallId`, and its end hands its report back.
 */
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { z } from "zod";
import type { AgentSessionEvent, SubagentChannel } from "./pi-sdk";
import { AgentStream } from "./stream";
import { chunkText, isRecord, textContent } from "./translate";

const startSchema = z.object({ toolCallId: z.string(), name: z.string(), model: z.string().optional() });
const eventSchema = z.object({ toolCallId: z.string(), event: z.object({ type: z.string() }).passthrough() });
/** `state` is agents.ts's: `done`, or `failed` / `stopped` (a died child is `failed`). */
const endSchema = z.object({ toolCallId: z.string(), state: z.string(), report: z.string().nullish() });

/** `_meta.webmux.subagent` of a launch call: running in the background until it ends with its report. */
export interface WebmuxSubagent {
  agentType: string | null;
  inBackground: boolean;
  report: string | null;
}

function launchUpdate(toolCallId: string, subagent: WebmuxSubagent, title?: string): SessionUpdate {
  return {
    sessionUpdate: "tool_call_update",
    toolCallId,
    ...(title ? { title } : {}),
    _meta: { webmux: { subagent } },
  };
}

/** A subagent's end: its launch call fails unless it is done, and shows the report, never the launch's own result. */
function endUpdate(toolCallId: string, agentType: string | null, state: string, report: string | null): SessionUpdate {
  return {
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: state === "done" ? "completed" : "failed",
    content: textContent(report ?? ""),
    _meta: { webmux: { subagent: { agentType, inBackground: false, report } satisfies WebmuxSubagent } },
  };
}

/** One of a subagent's updates, marked with the call that launched it. */
function childUpdate(update: SessionUpdate, parentToolCallId: string): SessionUpdate {
  const webmux = isRecord(update._meta?.webmux) ? update._meta.webmux : {};
  return { ...update, _meta: { ...update._meta, webmux: { ...webmux, parentToolCallId } } };
}

interface RunningSubagent {
  agentType: string | null;
  stream: AgentStream;
  /** The chunks of the subagent's latest message, held until something follows them: the last one is its report,
   *  which the end shows, so it is not sent as a step too. */
  heldText: SessionUpdate[];
}

export interface SubagentsOptions {
  cwd: string;
  emit(update: SessionUpdate): void;
  /** Whether the session's own tool call is still running: a subagent may end before its launch call does. */
  isToolCallRunning(toolCallId: string): boolean;
}

export class Subagents {
  private readonly running = new Map<string, RunningSubagent>();
  /** The ends of subagents whose launch call has not ended yet, sent once it has. */
  private readonly endsAfterLaunch = new Map<string, SessionUpdate>();

  constructor(private readonly options: SubagentsOptions) {}

  handle(channel: SubagentChannel, data: unknown): void {
    switch (channel) {
      case "subagent:start": {
        const parsed = startSchema.safeParse(data);
        if (parsed.success) this.start(parsed.data.toolCallId, parsed.data.name, parsed.data.model ?? null);
        break;
      }
      case "subagent:event": {
        const parsed = eventSchema.safeParse(data);
        const subagent = parsed.success ? this.running.get(parsed.data.toolCallId) : undefined;
        if (!parsed.success || !subagent) return;
        try {
          // Only its `type` is checked: the child is the same pi, whose RPC mode prints its session events as they
          // are. One that is not what pi sends is dropped.
          subagent.stream.handle(parsed.data.event as AgentSessionEvent);
        } catch {
          // Dropped, as said above.
        }
        break;
      }
      case "subagent:end": {
        const parsed = endSchema.safeParse(data);
        if (parsed.success) this.end(parsed.data.toolCallId, parsed.data.state, parsed.data.report?.trim() || null);
        break;
      }
    }
  }

  /** The session's own tool call `toolCallId` ended: a subagent it launched that ended already reports now. */
  launchEnded(toolCallId: string): void {
    const end = this.endsAfterLaunch.get(toolCallId);
    if (!end) return;
    this.endsAfterLaunch.delete(toolCallId);
    this.options.emit(end);
  }

  private start(toolCallId: string, name: string, agentType: string | null): void {
    const subagent: RunningSubagent = {
      agentType,
      heldText: [],
      stream: new AgentStream({
        cwd: this.options.cwd,
        // The subagent's own ids are only unique within its session.
        toolCallIdPrefix: `${toolCallId}/`,
        emit: (update) => this.childUpdate(subagent, childUpdate(update, toolCallId)),
      }),
    };
    this.running.set(toolCallId, subagent);
    this.options.emit(launchUpdate(toolCallId, { agentType, inBackground: true, report: null }, name));
  }

  private childUpdate(subagent: RunningSubagent, update: SessionUpdate): void {
    const isText = update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk";
    const held = subagent.heldText[0];
    if (!isText || (held && "messageId" in held && "messageId" in update && held.messageId !== update.messageId)) {
      this.flushText(subagent);
    }
    if (isText) subagent.heldText.push(update);
    else this.options.emit(update);
  }

  private flushText(subagent: RunningSubagent, report: string | null = null): void {
    const text = chunkText(subagent.heldText.filter((update) => update.sessionUpdate === "agent_message_chunk"));
    const isReport = report !== null && text.trim() === report;
    for (const update of subagent.heldText) {
      if (!(isReport && update.sessionUpdate === "agent_message_chunk")) this.options.emit(update);
    }
    subagent.heldText = [];
  }

  private end(toolCallId: string, state: string, report: string | null): void {
    const subagent = this.running.get(toolCallId);
    if (!subagent) return;
    this.running.delete(toolCallId);
    this.flushText(subagent, report);
    subagent.stream.failUnfinishedToolCalls();
    const end = endUpdate(toolCallId, subagent.agentType, state, report);
    if (this.options.isToolCallRunning(toolCallId)) this.endsAfterLaunch.set(toolCallId, end);
    else this.options.emit(end);
  }
}
