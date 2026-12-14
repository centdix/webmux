/**
 * The background subagents of a user's extension (`agents.ts`), which tells of them on pi's event bus, shown as
 * claude-agent-acp shows a background `Agent` call: the launch call carries `_meta.webmux.subagent`, the subagent's
 * messages and tool calls carry `_meta.webmux.parentToolCallId`, and its end hands its report back.
 */
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { z } from "zod";
import type { AgentSessionEvent } from "./pi-sdk";
import { AgentStream } from "./stream";
import { isRecord } from "./translate";

/** What the extension emits, each keyed by the id of the tool call that started the subagent. */
export const SUBAGENT_CHANNELS = ["subagent:start", "subagent:event", "subagent:end"] as const;
export type SubagentChannel = (typeof SUBAGENT_CHANNELS)[number];

const startSchema = z.object({ toolCallId: z.string(), name: z.string(), model: z.string().optional() });
/** The child's event as its RPC mode printed it: one of pi's session events. */
const eventSchema = z.object({ toolCallId: z.string(), event: z.object({ type: z.string() }).passthrough() });
const endSchema = z.object({ toolCallId: z.string(), report: z.string().optional() });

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

/** One of a subagent's updates, marked with the call that launched it. */
function childUpdate(update: SessionUpdate, parentToolCallId: string): SessionUpdate {
  const webmux = isRecord(update._meta?.webmux) ? update._meta.webmux : {};
  return { ...update, _meta: { ...update._meta, webmux: { ...webmux, parentToolCallId } } };
}

export class Subagents {
  private readonly running = new Map<string, { agentType: string | null; stream: AgentStream }>();

  constructor(private readonly options: { cwd: string; emit(update: SessionUpdate): void }) {}

  handle(channel: SubagentChannel, data: unknown): void {
    switch (channel) {
      case "subagent:start": {
        const parsed = startSchema.safeParse(data);
        if (!parsed.success) return;
        const { toolCallId, name, model } = parsed.data;
        const agentType = model ?? null;
        const stream = new AgentStream({
          cwd: this.options.cwd,
          // The subagent's own ids are only unique within its session.
          toolCallIdPrefix: `${toolCallId}/`,
          emit: (update) => this.options.emit(childUpdate(update, toolCallId)),
        });
        this.running.set(toolCallId, { agentType, stream });
        this.options.emit(launchUpdate(toolCallId, { agentType, inBackground: true, report: null }, name));
        break;
      }
      case "subagent:event": {
        const parsed = eventSchema.safeParse(data);
        // A validated boundary: the child is the same pi, whose RPC mode prints its session events as they are.
        if (parsed.success)
          this.running.get(parsed.data.toolCallId)?.stream.handle(parsed.data.event as AgentSessionEvent);
        break;
      }
      case "subagent:end": {
        const parsed = endSchema.safeParse(data);
        const subagent = parsed.success ? this.running.get(parsed.data.toolCallId) : undefined;
        if (!parsed.success || !subagent) return;
        const { toolCallId, report } = parsed.data;
        this.running.delete(toolCallId);
        subagent.stream.failUnfinishedToolCalls();
        this.options.emit(
          launchUpdate(toolCallId, { agentType: subagent.agentType, inBackground: false, report: report || null }),
        );
        break;
      }
    }
  }
}
