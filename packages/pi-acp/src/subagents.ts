/**
 * The background subagents of a user's extension (`agents.ts`), which tells of them on pi's event bus, each sent as a
 * session of its own (ACP subagents): the session that launched it announces it and says how it ends, and its messages
 * and tool calls are updates of its session. Its report is its last message.
 */
import { randomUUID } from "node:crypto";
import { RequestError, type SessionUpdate, type StateUpdate } from "@agentclientprotocol/sdk";
import { z } from "zod";
import type { AgentSessionEvent, SubagentChannel } from "./pi-sdk";
import { AgentStream } from "./stream";

const startSchema = z.object({ toolCallId: z.string(), name: z.string(), model: z.string().optional() });
const eventSchema = z.object({ toolCallId: z.string(), event: z.object({ type: z.string() }).passthrough() });
/** `state` is agents.ts's: `done`, or `failed` / `stopped` (a died child is `failed`). */
const endSchema = z.object({ toolCallId: z.string(), state: z.string(), report: z.string().nullish() });

/** The state a subagent ends in. One that did not end `done` failed for the reason its report gives, unless the user
 *  stopped it. */
function endState(state: string, report: string | null): StateUpdate {
  switch (state) {
    case "done":
      return { state: "idle", stopReason: "end_turn" };
    case "stopped":
      return { state: "idle", stopReason: "cancelled" };
    default:
      return {
        state: "idle",
        stopReason: "error",
        error: { code: RequestError.internalError().code, message: report ?? "The subagent failed" },
      };
  }
}

interface RunningSubagent {
  sessionId: string;
  stream: AgentStream;
}

export interface SubagentsOptions {
  cwd: string;
  /** Sends an update of the session `sessionId`: a subagent's, or the one that launched it by default. */
  emit(update: SessionUpdate, sessionId?: string): void;
}

export class Subagents {
  /** By the id of the tool call that launched each. */
  private readonly running = new Map<string, RunningSubagent>();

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

  private start(toolCallId: string, title: string, model: string | null): void {
    const { cwd, emit } = this.options;
    const sessionId = randomUUID();
    this.running.set(toolCallId, {
      sessionId,
      stream: new AgentStream({ cwd, emit: (update) => emit(update, sessionId) }),
    });
    emit({ sessionUpdate: "subagent_update", sessionId, title, description: model, state: { state: "running" } });
  }

  private end(toolCallId: string, state: string, report: string | null): void {
    const subagent = this.running.get(toolCallId);
    if (!subagent) return;
    this.running.delete(toolCallId);
    subagent.stream.failUnfinishedToolCalls();
    this.options.emit({
      sessionUpdate: "subagent_update",
      sessionId: subagent.sessionId,
      state: endState(state, report),
    });
  }
}
